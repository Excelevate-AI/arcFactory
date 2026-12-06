import { openRunStore } from '../store/index.ts';
import { randomIdSource } from './ids.ts';
import type { ControllerDeps, RunOutcome, SliceRunInput } from './types.ts';
import { CancelledError, recordCancellation, throwIfAborted } from './cancel.ts';
import { mapFileDigest, stagePacket } from './handoff.ts';
import { attemptLoop } from './loop.ts';
import { admit, freezeAt } from './admission.ts';
import { headSha } from '../workspace/index.ts';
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
  const base = await headSha(st.deps.repoRoot);
  const frozen = freezeAt(st.deps, admission.frozen, base);
  st.frozen = frozen;
  st.label = 'in_progress';
  emit(st, 'slice.admitted', { owner: frozen.slice.owner, planRevision: frozen.planRevision, size: admission.risk.size, requiredGates: admission.risk.requiredGates, mode: st.deps.mode });
  emit(st, 'slice.frozen', {
    digest: frozen.digest, base, planRevision: frozen.planRevision, allowedPaths: frozen.slice.allowedPaths,
    allowedData: frozen.slice.allowedData, checks: frozen.checks.map((c) => c.id), limits: frozen.limits, owner: frozen.slice.owner,
  });
  st.mapDigest = mapFileDigest(st.deps.repoRoot);
  const assume = [`base revision ${base} is the repository HEAD at admission`];
  if (frozen.slice.allowedData.length === 0) assume.push('no data beyond the repository is permitted: the slice declares no allowedData');
  for (const text of assume) { st.assumptions.push(text); emit(st, 'assumption.recorded', { text }); }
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
  const lock = store.acquireWriterLock({ runId, owner: 'controller' });
  if (!lock.ok) {
    st.label = 'blocked';
    st.stopReason = 'blocked';
    st.reasons.push(...lock.errors);
    return buildOutcome(st);
  }
  try {
    emit(st, 'run.started', { mode: deps.mode });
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
