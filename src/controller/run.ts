import { openRunStore } from '../store/index.ts';
import { randomIdSource } from './ids.ts';
import type { ControllerDeps, RunOutcome, SliceRunInput } from './types.ts';
import { CancelledError, recordCancellation, throwIfAborted } from './cancel.ts';
import { mapFileDigest, stagePacket } from './handoff.ts';
import { attemptLoop } from './loop.ts';
import { admit, freezeAt } from './admission.ts';
import { headSha } from '../workspace/index.ts';
import { preflightRun } from './pack.ts';
import { currentBranch, watchedRemoteRefs } from './drift.ts';
import { buildOutcome, emit, newState, queueDecision, stop } from './state.ts';
import type { RunState } from './state.ts';

async function execute(st: RunState): Promise<void> {
  throwIfAborted(st, 'starting');
  const admission = admit(st.deps, st.input.sliceId, st.input.doneSliceIds ?? []);
  st.slice = st.deps.map.slices.find((s) => s.id === st.input.sliceId);
  if (!admission.ok) {
    for (const d of admission.decisions) queueDecision(st, { kind: 'decision', action: d.action, target: d.target, scope: `slice:${st.input.sliceId}`, humanOnly: true, summary: d.summary, reason: 'missing decision' });
    return stop(st, admission.stopReason, admission.reasons);
  }
  const resume = st.input.resume;
  const base = resume?.frozen?.base ?? await headSha(st.deps.repoRoot);
  const frozen = freezeAt(st.deps, admission.frozen, base);
  st.frozen = frozen;
  st.label = 'in_progress';
  st.mapDigest = mapFileDigest(st.deps.repoRoot);
  const assume = [`base revision ${base} is the repository HEAD at admission`];
  if (frozen.slice.allowedData.length === 0) assume.push('no data beyond the repository is permitted: the slice declares no allowedData');
  if (resume?.frozen) {
    // Already admitted and frozen by the run that died: the approved scope must still be exactly what it froze.
    st.assumptions.push(...assume);
    if (frozen.digest !== resume.frozen.digest) {
      return stop(st, 'blocked', [`the approved scope of slice ${frozen.slice.id} changed since this run froze it; this needs a new scope revision before the run can continue`]);
    }
    return attemptLoop(st);
  }
  const branch = await currentBranch(st.deps.repoRoot);
  const remoteRefs = await watchedRemoteRefs(st.deps.repoRoot, branch, frozen.slice.id);
  emit(st, 'slice.admitted', { owner: frozen.slice.owner, planRevision: frozen.planRevision, size: admission.risk.size, requiredGates: admission.risk.requiredGates, mode: st.deps.mode });
  emit(st, 'slice.frozen', {
    digest: frozen.digest, base, planRevision: frozen.planRevision, allowedPaths: frozen.slice.allowedPaths,
    branch, remoteRefs, allowedData: frozen.slice.allowedData, checks: frozen.checks.map((c) => c.id), limits: frozen.limits, owner: frozen.slice.owner,
  });
  for (const text of assume) { st.assumptions.push(text); emit(st, 'assumption.recorded', { text }); }
  // After the slice is admitted and frozen (so the log and the floor show where it stopped) but before any workspace or role exists: if the
  // binding sections of the briefs cannot fit the budget, stop here. Nothing was launched and nothing in the repository changed.
  const tooBig = preflightRun(st, frozen);
  if (tooBig !== null) return stop(st, 'pack_budget_too_small', [tooBig]);
  await attemptLoop(st);
}

export async function runSlice(deps: ControllerDeps, input: SliceRunInput): Promise<RunOutcome> {
  const runId = input.runId ?? (deps.ids ?? randomIdSource).next('run');
  let store = deps.store;
  if (!store) {
    const opened = openRunStore(deps.stateDir, deps.clock);
    if (!opened.ok) throw new Error(opened.errors.join('; '));
    store = opened.value;
  }
  const st = newState(deps, input, store, runId);
  if (input.resume?.startedAt) st.startedAt = new Date(input.resume.startedAt);
  if (input.resume?.makerContextIds) st.makerContextIds = [...input.resume.makerContextIds];
  if (input.resume?.receipts) st.receipts = [...input.resume.receipts];
  if (input.resume?.checkerResult) st.checkerResult = input.resume.checkerResult;
  const lock = input.resume?.lock ? { ok: true as const, value: input.resume.lock } : store.acquireWriterLock({ runId, owner: 'controller' });
  if (!lock.ok) {
    st.label = 'blocked';
    st.stopReason = 'blocked';
    st.reasons.push(...lock.errors);
    return buildOutcome(st);
  }
  try {
    if (input.resume) emit(st, 'note', { kind: 'run.resumed' });
    else emit(st, 'run.started', { mode: deps.mode });
    try {
      await execute(st);
    } catch (e) {
      if (!(e instanceof CancelledError)) throw e;
      recordCancellation(st, e);
    }
    await stagePacket(st);
  } catch (e) {
    st.error = e;
    throw e;
  } finally {
    emit(st, 'run.finished', { label: st.label, stopReason: st.stopReason ?? null, attempts: st.attempts, ...(st.error ? { error: String(st.error) } : {}) });
    lock.value.release();
  }
  return buildOutcome(st);
}
