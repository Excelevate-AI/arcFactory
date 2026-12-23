import { basename, dirname, join } from 'node:path';
import { captureCandidate, createWorkspace, repoFingerprint, scopeViolations } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { Candidate } from '../domain/types.ts';
import type { Pack } from '../pack/index.ts';
import { callRole } from './invoke.ts';
import { buildRolePack } from './pack.ts';
import { makerMayPush } from './gates.ts';
import { throwIfAborted } from './cancel.ts';
import { boundary, emit, queueDecision, stop } from './state.ts';
import type { RunState } from './state.ts';

/** `<stateDir>-workspaces/<runId>-<attempt>`: beside, not inside, the private state dir. */
export function workspaceDirFor(stateDir: string, runId: string, attempt: number): string {
  return join(dirname(stateDir), `${basename(stateDir)}-workspaces`, `${runId}-${attempt}`);
}

export const MAKER_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];

export type MakerAttempt =
  | { ok: true; ws: Workspace; candidate: Candidate; contextId: string }
  | { ok: false };

/** One bounded try: effect-recorded worktree, maker invocation, exact candidate capture. */
export async function makerAttempt(st: RunState, attempt: number, repair: Record<string, unknown> | undefined): Promise<MakerAttempt> {
  const { deps } = st;
  const frozen = st.frozen!;
  const slice = frozen.slice;
  throwIfAborted(st, 'starting a maker attempt');
  // Sibling of the private state dir, never inside it: the maker's editable tree must not contain run state (ADR-001, AF-013).
  const dir = workspaceDirFor(deps.stateDir, st.runId, attempt);
  const key = `${st.runId}:${attempt}:workspace`;
  const resumed = st.input.resume?.attempt === attempt ? st.input.resume : undefined;

  // The brief a maker (or repair) reads is built before any workspace exists, so a pack that cannot be built stops the attempt with nothing created.
  const willInvoke = !resumed?.candidate && !resumed?.maker;
  let pack: Pack | undefined;
  if (willInvoke) {
    const built = buildRolePack(st, repair ? 'repair' : 'maker', { attempt, ...(repair ? { repair } : {}) });
    if (!built.ok) { stop(st, 'pack_budget_too_small', [built.reason]); return { ok: false }; }
    pack = built.pack;
  }

  let ws: Workspace;
  if (resumed?.workspaceReady) {
    ws = { repoRoot: deps.repoRoot, dir, base: frozen.base, branch: null };
  } else {
    const intent = st.store.intend({ runId: st.runId, sliceId: slice.id, kind: 'workspace.create', target: dir, idempotencyKey: key, data: { base: frozen.base, attempt } });
    if (!intent.ok) { stop(st, 'blocked', intent.errors); return { ok: false }; }
    await boundary(st, 'workspace.intended', { key, dir });
    const created = await createWorkspace({ repoRoot: deps.repoRoot, base: frozen.base, dir, stateDir: deps.stateDir });
    if (!created.ok) {
      st.store.markUnknown(key, { error: created.errors.join('; ') });
      stop(st, 'blocked', [`workspace could not be created: ${created.errors.join('; ')}`]);
      return { ok: false };
    }
    ws = created.value;
    await boundary(st, 'workspace.created', { key, dir });
    st.store.confirm(key, { dir, base: frozen.base });
  }
  st.workspace = ws;

  let contextId: string;
  let reported: string | undefined;
  if (resumed?.candidate) {
    // Captured before the crash and still exactly what the worktree holds: no new commit, no new event.
    st.candidate = resumed.candidate;
    return finishMakerAttempt(st, ws, resumed.candidate, resumed.maker?.contextId ?? '');
  }
  if (resumed?.maker) {
    // The maker's result is already on record; only the capture was lost.
    contextId = resumed.maker.contextId;
    reported = resumed.maker.reportedHead;
  } else {
    const fingerprint = await repoFingerprint(deps.repoRoot);
    const called = await callRole(st, {
      role: 'maker', stage: 'build', attempt, inputRevision: frozen.base, allowedTools: MAKER_TOOLS,
      allowedPaths: slice.allowedPaths, policy: { allowRepoLog: false, allowPush: makerMayPush(st), allowPr: false },
      brief: {
        goal: frozen.brief.goal, constraints: frozen.brief.constraints, definitionOfDone: frozen.brief.definitionOfDone,
        acceptance: frozen.acceptance, allowedPaths: slice.allowedPaths, allowedData: slice.allowedData,
        base: frozen.base, workspaceDir: dir, ...(repair ? { repair } : {}),
      },
      ...(pack ? { pack } : {}),
      watch: [deps.repoRoot, dir],
    });
    if (!called.ok) {
      // A blocked maker that asks a well-formed question (the bridge validated it) parks the run on a waiting decision instead of just failing. Only when it caused no
      // unapproved effect: a result that also broke the effect rules is a violation first and a question never.
      const ask = called.result?.status === 'blocked' && !called.violations?.length ? called.result.decision : undefined;
      if (ask) {
        queueDecision(st, { kind: 'decision', action: 'answer_maker_question', target: `slice:${slice.id}`, scope: `slice:${slice.id}`, humanOnly: false, summary: ask.question, reason: 'the maker asked for a decision' }, { options: ask.options });
        stop(st, 'blocked', [`the maker asked a question and is waiting for you: ${ask.question} (answer with "arcfactory answer <id> <option number>", then run the slice again)`]);
      } else stop(st, 'blocked', [called.reason]);
      return { ok: false };
    }
    if ((await repoFingerprint(deps.repoRoot)) !== fingerprint) {
      stop(st, 'blocked', ['the maker changed the base repository outside its worktree']);
      return { ok: false };
    }
    contextId = called.result.contextId;
    reported = called.result.candidateHead;
  }

  const captured = await captureCandidate(ws, { sliceId: slice.id, attempt, clock: deps.clock });
  if (!captured.ok) {
    stop(st, 'blocked', [captured.errors.includes('no_changes') ? 'the maker produced no changes' : `candidate could not be captured: ${captured.errors.join('; ')}`]);
    return { ok: false };
  }
  const candidate = captured.value;
  st.candidate = candidate;
  await boundary(st, 'candidate.committed', { head: candidate.head });
  emit(st, 'candidate.captured', { base: candidate.base, head: candidate.head, changedPaths: candidate.changedPaths }, { attempt });

  if (!resumed?.recapture && reported !== candidate.head) {
    emit(st, 'candidate.invalidated', { head: candidate.head, reason: 'head_mismatch', reported }, { attempt });
    stop(st, 'blocked', [`the maker reported head ${String(reported)} but the worktree is at ${candidate.head}`]);
    return { ok: false };
  }
  return finishMakerAttempt(st, ws, candidate, contextId);
}

/** Scope is checked on every path to a candidate, including one recovered after a crash. */
function finishMakerAttempt(st: RunState, ws: Workspace, candidate: Candidate, contextId: string): MakerAttempt {
  const outside = scopeViolations(candidate.changedPaths, st.frozen!.slice.allowedPaths);
  if (outside.length > 0) {
    st.scopeViolations = outside;
    stop(st, 'blocked', [`candidate changed paths outside the slice scope: ${outside.join(', ')}`]);
    return { ok: false };
  }
  return { ok: true, ws, candidate, contextId };
}
