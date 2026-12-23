import { isSimulated } from '../bridge/index.ts';
import { openWaiting, readApprovalLedger } from '../policy/index.ts';
import type { RunStore } from '../store/index.ts';
import type { Candidate, CheckReceipt, CheckerFinding, CheckerResult, EventType, Slice, StopReason } from '../domain/types.ts';
import type { ReadinessResult } from '../readiness/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { FrozenScope } from './admission.ts';
import type { ControllerDeps, DecisionItem, RunOutcome, SliceRunInput } from './types.ts';

/** Mutable state of one run. Everything the outcome reports lives here; nothing else is global. */
export interface RunState {
  deps: ControllerDeps;
  input: SliceRunInput;
  store: RunStore;
  runId: string;
  slice: Slice | undefined;
  label: RunOutcome['label'];
  stopReason: StopReason | undefined;
  reasons: string[];
  waiting: DecisionItem[];
  attempts: number;
  error: unknown;
  readiness: ReadinessResult | undefined;
  candidate: Candidate | null;
  receipts: CheckReceipt[];
  checkerResult: CheckerResult | null;
  findings: CheckerFinding[];
  assumptions: string[];
  guard: RunOutcome['guard'];
  /** Paths a checker must evidence for a flagged candidate (N7): the guard paths plus any path whose own diff weakens a test. */
  reviewPaths: string[];
  packet: RunOutcome['packet'] | undefined;
  fiveLineReport: string[];
  cancellation: RunOutcome['cancellation'] | undefined;
  frozen: FrozenScope | undefined;
  workspace: Workspace | undefined;
  mapDigest: string | null;
  makerContextIds: string[];
  scopeViolations: string[];
  startedAt: Date;
}

export function newState(deps: ControllerDeps, input: SliceRunInput, store: RunStore, runId: string): RunState {
  return {
    deps, input, store, runId, slice: undefined, label: 'not_started', stopReason: undefined, reasons: [], waiting: [],
    attempts: 0, error: undefined, readiness: undefined, candidate: null, receipts: [], checkerResult: null, findings: [],
    assumptions: [], guard: { flagged: false, paths: [], weakened: [] }, reviewPaths: [], packet: undefined, fiveLineReport: [], cancellation: undefined,
    frozen: undefined, workspace: undefined, mapDigest: null, makerContextIds: [], scopeViolations: [], startedAt: deps.clock.now(),
  };
}

export function emit(st: RunState, type: EventType, data: Record<string, unknown> = {}, extra: { attempt?: number } = {}): void {
  st.store.append({ type, runId: st.runId, sliceId: st.input.sliceId, ...extra, data });
}

/** Tell the crash-injection seam that a recoverable boundary was just crossed. No-op in production. */
export async function boundary(st: RunState, name: string, info: Record<string, unknown> = {}): Promise<void> {
  await st.deps.hooks?.boundary(name, info);
}

export function notReady(reasons: string[]): ReadinessResult {
  return { state: 'not_ready', reasons, blockers: reasons, waits: [], checkStates: {}, acceptanceStates: {}, requiredCheckIds: [] };
}

/** Stop the run in a blocked state with a recorded reason. */
export function stop(st: RunState, reason: StopReason, reasons: string[]): void {
  st.stopReason = reason;
  st.reasons.push(...reasons);
  st.label = 'blocked';
  emit(st, 'slice.label', { label: st.label, reason: reasons.join('; '), stopReason: reason, reasons });
}

/**
 * Queue something only a human can answer. Payloads follow EventDataShapes: a missing decision is
 * `decision.queued`, an approval request is `approval.waiting` (one event, so status lists it once).
 */
export function queueDecision(st: RunState, item: Omit<DecisionItem, 'id' | 'runId' | 'sliceId'>, eventData: Record<string, unknown> = {}): DecisionItem {
  const ids = st.deps.ids ?? { next: (k: string) => `${k}-${st.waiting.length + 1}` };
  const full: DecisionItem = { ...item, id: ids.next('decision'), runId: st.runId, sliceId: st.input.sliceId };
  if (full.kind === 'approval') {
    // A resumed run asks the same question again: keep the item the owner can already see instead of adding a second one.
    const again = unansweredApproval(st, full);
    if (again) { st.waiting.push({ ...full, id: again }); return st.waiting[st.waiting.length - 1]!; }
  }
  st.waiting.push(full);
  const owner = st.slice?.owner;
  if (full.kind === 'approval') {
    emit(st, 'approval.waiting', {
      id: full.id, action: full.action, target: full.target, ...(owner ? { owner } : {}), scope: full.scope,
      ...(full.candidateHead ? { candidateHead: full.candidateHead } : {}), mode: st.deps.mode, reason: full.reason, ...eventData,
    });
  } else {
    emit(st, 'decision.queued', { id: full.id, question: full.summary, ...(owner ? { owner } : {}), action: full.action, target: full.target, reason: full.reason, ...eventData });
  }
  st.deps.onDecisionQueued?.(full);
  return full;
}

/** The id of an earlier `approval.waiting` of this run for the same action, target and candidate that nothing has answered yet. */
function unansweredApproval(st: RunState, item: DecisionItem): string | null {
  const events = st.store.readRun(st.runId);
  if (!events.ok) return null;
  const open = openWaiting(events.value, readApprovalLedger(events.value));
  const same = open.filter((e) => e.type === 'approval.waiting' && e.data['action'] === item.action && e.data['target'] === item.target
    && e.data['candidateHead'] === item.candidateHead);
  const id = same.at(-1)?.data['id'];
  return typeof id === 'string' ? id : null;
}

export function buildOutcome(st: RunState): RunOutcome {
  const events = st.store.readRun(st.runId);
  return {
    runId: st.runId, sliceId: st.input.sliceId, label: st.label,
    readiness: st.readiness ?? notReady([...st.reasons]),
    candidate: st.candidate, receipts: st.receipts, checkerResult: st.checkerResult, attempts: st.attempts,
    ...(st.stopReason ? { stopReason: st.stopReason } : {}),
    reasons: st.reasons, findings: st.findings, waiting: st.waiting, assumptions: st.assumptions, guard: st.guard,
    ...(st.packet ? { packet: st.packet } : {}), fiveLineReport: st.fiveLineReport,
    simulated: isSimulated(st.deps.runner),
    ...(st.cancellation ? { cancellation: st.cancellation } : {}),
    events: events.ok ? events.value.length : 0,
  };
}
