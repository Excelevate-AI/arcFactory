import { fingerprintFinding, nextRepair, repairKindOf } from '../readiness/index.ts';
import { removeWorkspace } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { Candidate, CheckReceipt, CheckerFinding, ProjectPolicy } from '../domain/types.ts';
import { liveScopeDigest } from './admission.ts';
import { throwIfAborted } from './cancel.ts';
import { checkerAttempt } from './checker.ts';
import { judge } from './judge.ts';
import { makerAttempt, workspaceDirFor } from './maker.ts';
import { boundary, emit, stop } from './state.ts';
import { checkSpend, UNMEASURABLE_SPEND } from './spend.ts';
import type { RunState } from './state.ts';
import { gateActions, openGatesFor, requestGateApprovals } from './gates.ts';
import { REASONS } from '../readiness/index.ts';
import { guardCandidate, runChecks } from './verify.ts';
import { pristineView } from './pristine.ts';

/** AF-011: the approved inputs frozen at admission must still be what the live inputs say; otherwise the slice is blocked. */
function scopeIntact(st: RunState): boolean {
  const frozen = st.frozen!;
  if (liveScopeDigest(st.deps, frozen.slice.id, frozen.base) === frozen.digest) return true;
  emit(st, 'note', { kind: 'scope_changed', frozenDigest: frozen.digest });
  stop(st, 'blocked', [`the frozen scope of slice ${frozen.slice.id} changed during the run; this needs a new scope revision`]);
  return false;
}

/** A failed required check is evidence the maker can act on: turn it into a reproducible finding. */
function findingFromReceipt(st: RunState, r: CheckReceipt): CheckerFinding {
  const def = st.frozen!.checks.find((c) => c.id === r.checkId);
  const item = st.frozen!.acceptance.find((a) => a.checkIds.includes(r.checkId));
  return {
    id: `check-${r.checkId}`, severity: 'blocker', summary: `required check ${r.checkId} failed (${r.cause ?? 'fail'})`,
    assertion: `check ${r.checkId} exits 0 on candidate ${r.candidateHead.slice(0, 7)}: ${r.outputExcerpt.trim().slice(-300)}`,
    reproduction: def?.kind === 'judge' ? `hidden judge check ${r.checkId}: the tests are held outside the repository and are not shown to the maker` : def ? [def.command, ...def.args].join(' ') : r.checkId,
    ...(item ? { acceptanceId: item.id } : {}),
  };
}

function repairInput(st: RunState, candidate: Candidate, findings: CheckerFinding[]): Record<string, unknown> {
  return {
    previousAttempt: candidate.attempt, previousHead: candidate.head, findings,
    previousReceipts: st.receipts.filter((r) => r.candidateHead === candidate.head).map((r) => ({ checkId: r.checkId, state: r.state, cause: r.cause ?? null, outputExcerpt: r.outputExcerpt })),
  };
}

/** Maker, checks, checker, verdict; repeat with the findings until ready or a cap stops it (AF-020). */
export async function attemptLoop(st: RunState): Promise<void> {
  const { deps } = st;
  const limits = st.frozen!.limits;
  const capped: ProjectPolicy = { ...deps.policy, ...limits };
  const resume = st.input.resume;
  const sightings: string[] = [...(resume?.sightings ?? [])];
  let repair: Record<string, unknown> | undefined = resume?.repair;
  let previous: Workspace | undefined = resume?.attempt && resume.attempt > 1
    ? { repoRoot: deps.repoRoot, dir: workspaceDirFor(deps.stateDir, st.runId, resume.attempt - 1), base: st.frozen!.base, branch: null }
    : undefined;

  for (let attempt = st.input.resume?.attempt ?? 1; ; attempt++) {
    throwIfAborted(st, 'between attempts');
    const cap = deps.policy.maxSpendUsd;
    if (cap !== undefined) {
      const spend = checkSpend(st, cap);
      const fmt = spend.spentUsd.toFixed(4);
      if (spend.kind === 'reached') {
        emit(st, 'note', { kind: 'spend_cap_reached', spentUsd: spend.spentUsd, capUsd: cap }, { attempt });
        stop(st, 'blocked', [`the run's estimated model spend (USD ${fmt}) reached your cap of USD ${cap} (maxSpendUsd); no further maker call was made. The figure is an estimate from the proxy's meter or the runner's own report, and a call already running when the cap is crossed is not interrupted. Raise maxSpendUsd in .arcfactory/project.json and run the slice again to continue.`]);
        return;
      }
      if (spend.kind === 'unmeasured') {
        emit(st, 'note', { kind: 'spend_unmeasured', why: spend.why, spentUsd: spend.spentUsd, capUsd: cap, action: UNMEASURABLE_SPEND }, { attempt });
        if (UNMEASURABLE_SPEND === 'stop') {
          stop(st, 'blocked', [`maxSpendUsd is set (USD ${cap}) but the run's spend cannot be measured: ${spend.why}. No further maker call was made, because a cap that cannot be checked would never stop anything. Use a runner that reports usage (the rooms profile does), or remove maxSpendUsd to run without a cap.`]);
          return;
        }
      }
    }
    st.attempts = attempt;
    const made = await makerAttempt(st, attempt, repair);
    if (previous) await dropWorkspace(st, previous, attempt - 1);
    if (!made.ok) return;
    st.makerContextIds.push(made.contextId);
    if (!scopeIntact(st)) return;
    // Autonomous mode queues the planned external actions up front and carries on. Guided mode defers them until the
    // evidence exists: the planned owner stop (export, draft PR) comes after guard, checks and checker, never before (D4).
    const autonomous = deps.mode === 'autonomous';
    if (autonomous) gateActions(st, attempt, made.candidate);
    await guardCandidate(st, made.ws, made.candidate);
    const view = pristineView(st, attempt, made.candidate);
    let receipts: CheckReceipt[];
    try {
      const ran = await runChecks(st, attempt, view, made.candidate);
      if (ran === null) return;
      receipts = ran;
      const checkerRecorded = st.input.resume?.attempt === attempt && st.checkerResult?.candidateHead === made.candidate.head;
      if (receipts.every((r) => r.state === 'pass') && !checkerRecorded && !(await checkerAttempt(st, attempt, made.ws, view, made.candidate)).ok) return;
    } finally { await view.release(); }
    await judge(st, attempt, made.ws, made.candidate);
    if (st.label === 'ready_for_owner_review') {
      if (!autonomous && gateActions(st, attempt, made.candidate)) {
        st.stopReason = 'gate_open';
        st.findings = st.checkerResult?.findings ?? [];
        st.reasons.push(`waiting for the owner at a planned stop: ${st.waiting.map((w) => `${w.action} on ${w.target}`).join('; ')}`);
        return;
      }
      st.stopReason = 'ready'; st.findings = st.checkerResult?.findings ?? []; return;
    }
    // Everything else holds and only policy gates are open: more repair cannot help; the owner has to approve them.
    const gates = openGatesFor(st, made.candidate);
    if (gates.length > 0 && st.readiness!.reasons.every((r) => gates.some((g) => r === REASONS.gateOpen(g)))) {
      requestGateApprovals(st, gates, made.candidate);
      st.stopReason = 'gate_open';
      st.findings = [];
      st.reasons.push(`waiting for the owner to approve ${gates.map((g) => `gate ${g}`).join(', ')} for candidate ${made.candidate.head.slice(0, 7)}`);
      return;
    }

    const verdict = st.checkerResult?.candidateHead === made.candidate.head ? st.checkerResult : null;
    const findings = verdict ? verdict.findings : receipts.filter((r) => r.state === 'fail').map((r) => findingFromReceipt(st, r));
    st.findings = findings;
    const decision = nextRepair({ attempts: attempt, findingFingerprints: sightings, startedAt: st.startedAt.toISOString(), now: deps.clock.now().toISOString() }, capped, findings);
    if (decision.action === 'stop') {
      st.stopReason = decision.reason ?? 'blocked';
      st.findings = decision.preservedFindings ?? findings;
      st.reasons.push(...st.readiness!.reasons);
      return;
    }
    sightings.push(...decision.sendToMaker!.map(fingerprintFinding));
    emit(st, 'repair.requested', { kind: repairKindOf(decision.sendToMaker!), findings: decision.sendToMaker, previousHead: made.candidate.head }, { attempt });
    emit(st, 'candidate.invalidated', { head: made.candidate.head, reason: 'repair' }, { attempt });
    repair = { repairKind: repairKindOf(decision.sendToMaker!), ...repairInput(st, made.candidate, decision.sendToMaker!) };
    previous = made.ws;
  }
}

/** Remove a superseded worktree; its commits stay in the shared object store for the maker to reuse. */
async function dropWorkspace(st: RunState, ws: Workspace, attempt: number): Promise<void> {
  const key = `${st.runId}:${attempt}:workspace.remove`;
  const intent = st.store.intend({ runId: st.runId, sliceId: st.input.sliceId, kind: 'workspace.remove', target: ws.dir, idempotencyKey: key });
  if (!intent.ok) return;
  await boundary(st, 'workspace.removing', { key, dir: ws.dir });
  const removed = await removeWorkspace(ws);
  if (removed.ok) st.store.confirm(key, { dir: ws.dir });
  else st.store.markUnknown(key, { error: removed.errors.join('; ') });
}
