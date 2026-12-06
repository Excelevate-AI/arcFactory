import { verifyCandidate } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { Candidate, CheckerResult } from '../domain/types.ts';
import { callRole } from './invoke.ts';
import { throwIfAborted } from './cancel.ts';
import { boundary, emit, stop } from './state.ts';
import type { RunState } from './state.ts';

/** Read-only: a checker can look at the candidate but has no tool that edits it (AF-014). */
export const CHECKER_TOOLS = ['Read', 'Grep', 'Glob'];

export type CheckerAttempt = { ok: true; result: CheckerResult } | { ok: false };

/**
 * AF-018: an independent review of the exact candidate. The bridge result has no verdict field, so the
 * controller derives one: `blocked` stays blocked, `fail` or any blocker/major finding is a fail, else pass.
 * The checker's brief holds the approved requirement and the candidate only, never maker context.
 */
export async function checkerAttempt(st: RunState, attempt: number, ws: Workspace, candidate: Candidate): Promise<CheckerAttempt> {
  const frozen = st.frozen!;
  const called = await callRole(st, {
    role: 'checker', stage: 'review', attempt, inputRevision: candidate.head, allowedTools: CHECKER_TOOLS,
    allowedPaths: frozen.slice.allowedPaths, policy: { allowRepoLog: false, allowPush: false, allowPr: false },
    brief: {
      goal: frozen.brief.goal, definitionOfDone: frozen.brief.definitionOfDone, acceptance: frozen.acceptance,
      candidate: { base: candidate.base, head: candidate.head, changedPaths: candidate.changedPaths },
      workspaceDir: ws.dir, readOnly: true,
    },
    watch: [st.deps.repoRoot, ws.dir],
  });
  throwIfAborted(st, 'the checker was finishing');
  const result = called.ok ? called.result : called.result;
  if (!called.ok && (called.violations || !result)) { stop(st, 'blocked', [called.reason]); return { ok: false }; }
  if (!result) { stop(st, 'blocked', ['checker returned no result']); return { ok: false }; }

  if (st.makerContextIds.includes(result.contextId)) {
    emit(st, 'checker.result', { verdict: 'blocked', contextId: result.contextId, rejected: true, candidateHead: candidate.head }, { attempt });
    stop(st, 'blocked', [`checker context ${result.contextId} was also used by the maker, so the review is not independent`]);
    return { ok: false };
  }
  if (!(await verifyCandidate(ws, candidate))) {
    emit(st, 'candidate.invalidated', { head: candidate.head, reason: 'checker_changed_candidate' }, { attempt });
    emit(st, 'checker.result', { verdict: 'blocked', contextId: result.contextId, rejected: true, candidateHead: candidate.head }, { attempt });
    stop(st, 'blocked', ['the checker changed the worktree or its head, so the candidate is invalidated']);
    return { ok: false };
  }

  const findings = result.findings ?? [];
  const blocking = findings.some((f) => f.severity === 'blocker' || f.severity === 'major');
  const verdict: CheckerResult['verdict'] = result.status === 'blocked' ? 'blocked' : result.status === 'fail' || blocking ? 'fail' : 'pass';
  const checkerResult: CheckerResult = {
    candidateHead: candidate.head, contextId: result.contextId, verdict, findings,
    ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
  };
  st.checkerResult = checkerResult;
  emit(st, 'checker.result', { ...checkerResult }, { attempt });
  await boundary(st, 'checker.result');
  return { ok: true, result: checkerResult };
}
