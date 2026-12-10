// `arcfactory stats`: counts taken from this project's own run log and nothing else (no transcripts, no model output, no clock but the log's).
// It is a pure function of the events: it appends nothing, and it counts only what the log records. Where the log has no record (for example
// a hold, which this version of arcFactory does not log) it says so instead of reporting zero.
import type { RunEvent } from '../domain/types.ts';
import { isKnownEventType } from './parse.ts';

/** Fewer ready slices than this and no average or rate is produced: counts only. */
export const MIN_READY_SLICES = 5;

type Data = Record<string, unknown>;
const dataOf = (e: RunEvent): Data => (e.data !== null && typeof e.data === 'object' && !Array.isArray(e.data) ? e.data : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const bump = (m: Record<string, number>, k: string, by = 1): void => { m[k] = (m[k] ?? 0) + by; };
const WHEN = (e: RunEvent): number => Date.parse(e.ts);

const STOP_REASONS = ['ready', 'blocked', 'max_attempts', 'repeated_finding', 'wall_clock', 'cancelled', 'gate_open', 'plan_not_approved', 'requirements_not_approved', 'boundary_not_verified', 'scope_unresolved', 'pack_budget_too_small'];
const LABELS = ['not_started', 'in_progress', 'blocked', 'ready_for_owner_review', 'stale'];
const VERDICTS = ['pass', 'fail', 'blocked'];
const RECEIPT_STATES = ['pass', 'fail', 'blocked'];
const SEVERITIES = ['blocker', 'major', 'minor'];
const ROLES = ['maker', 'checker', 'repair'];
/** A value outside the known set (another version, or a hand edit) is grouped, never echoed: log text does not reach this report. */
const known = (v: string | null, set: readonly string[]): string => (v !== null && set.includes(v) ? v : 'unrecognised');

export interface PackRoleStats { count: number; minBytes: number; maxBytes: number }

export interface StatsReport {
  schemaVersion: 1;
  basis: 'this project\'s run log only';
  window: { since: string | null; firstEvent: string | null; lastEvent: string | null };
  log: { eventsRead: number; eventsInWindow: number; corruptLines: number; tornBytes: number; unrecognisedEventTypes: number };
  runs: { count: number; finished: number; unfinished: number };
  slices: { seen: number; readyForOwnerReview: number; finalLabels: Record<string, number> };
  repairRounds: { total: number; slicesWithRepair: number; onReadySlices: number; sliceCountByRounds: Record<string, number> };
  checker: { results: number; rejected: number; verdicts: Record<string, number>; findings: { total: number; bySeverity: Record<string, number> } };
  checks: { receipts: number; byState: Record<string, number> };
  stopReasons: Record<string, number>;
  interventions: {
    approvalsGranted: number; approvalsRefused: number; unsignedApprovalsIgnored: number; resumes: number; itemsThatWaited: number;
    planApprovals: number; requirementsApprovals: number;
    /** Interventions (granted + refused approvals + resumes) on slices whose last label in the window is ready_for_owner_review. */
    onReadySlices: number;
    /** This version of arcFactory records no hold; the report says so rather than reporting zero. */
    holds: 'not recorded';
  };
  packs: { built: number; withOmissions: number; byRole: Record<string, PackRoleStats> } | null;
  sample: { readySlices: number; minimum: number; enough: boolean };
  /** Present only when there are enough ready slices. */
  averages: null | { repairRoundsPerReadySlice: number; interventionsPerReadySlice: number; meanPackBytes: number | null };
}

export interface StatsInput {
  events: readonly RunEvent[];
  corruptLines?: number;
  tornBytes?: number;
  /** Only events at or after this instant count. */
  since?: Date | null;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function computeStats(input: StatsInput): StatsReport {
  const since = input.since ?? null;
  const all = input.events;
  const inWindow = since ? all.filter((e) => { const t = WHEN(e); return Number.isFinite(t) && t >= since.getTime(); }) : [...all];
  const times = inWindow.map(WHEN).filter(Number.isFinite);
  const iso = (n: number): string => new Date(n).toISOString();

  // Runs: a run is a controller run id with a run.started or run.finished in the window (plan approvals use their own `plan-rN` ids and are not runs).
  const startedRuns = new Set<string>();
  const finishedRuns = new Set<string>();
  const stopReasons: Record<string, number> = {};
  for (const e of inWindow) {
    if (e.type === 'run.started') startedRuns.add(e.runId);
    if (e.type === 'run.finished') {
      finishedRuns.add(e.runId);
      const d = dataOf(e);
      const reason = str(d['stopReason']);
      bump(stopReasons, reason !== null ? known(reason, STOP_REASONS) : str(d['label']) === 'ready_for_owner_review' ? 'finished ready (no stop reason)' : 'none recorded');
    }
  }
  const allRuns = new Set([...startedRuns, ...finishedRuns]);
  const unfinished = [...startedRuns].filter((r) => !finishedRuns.has(r)).length;

  // Slices: any slice id the window mentions; ready means the LAST label recorded for it in the window says so.
  const sliceIds = new Set<string>();
  const lastLabel = new Map<string, string>();
  const repairBySlice = new Map<string, number>();
  for (const e of inWindow) {
    if (e.sliceId === undefined || typeof e.sliceId !== 'string') continue;
    sliceIds.add(e.sliceId);
    if (e.type === 'slice.label') lastLabel.set(e.sliceId, known(str(dataOf(e)['label']), LABELS));
    if (e.type === 'repair.requested') repairBySlice.set(e.sliceId, (repairBySlice.get(e.sliceId) ?? 0) + 1);
  }
  const ready = new Set([...lastLabel].filter(([, l]) => l === 'ready_for_owner_review').map(([s]) => s));
  const finalLabels: Record<string, number> = {};
  for (const l of lastLabel.values()) bump(finalLabels, l);

  const roundsDistribution: Record<string, number> = { '0': 0, '1': 0, '2': 0, '3 or more': 0 };
  let repairTotal = 0;
  let repairOnReady = 0;
  for (const id of sliceIds) {
    const n = repairBySlice.get(id) ?? 0;
    repairTotal += n;
    if (ready.has(id)) repairOnReady += n;
    bump(roundsDistribution, n >= 3 ? '3 or more' : String(n));
  }

  // Checker and checks.
  const verdicts: Record<string, number> = {};
  const severities: Record<string, number> = {};
  let checkerResults = 0;
  let checkerRejected = 0;
  let findingsTotal = 0;
  const receiptStates: Record<string, number> = {};
  let receipts = 0;
  for (const e of inWindow) {
    const d = dataOf(e);
    if (e.type === 'checker.result') {
      if (d['rejected'] === true) { checkerRejected++; continue; }
      checkerResults++;
      bump(verdicts, known(str(d['verdict']), VERDICTS));
      if (Array.isArray(d['findings'])) {
        for (const f of d['findings'] as unknown[]) {
          findingsTotal++;
          const sev = f !== null && typeof f === 'object' ? str((f as Data)['severity']) : null;
          bump(severities, known(sev, SEVERITIES));
        }
      }
    }
    if (e.type === 'check.receipt') { receipts++; bump(receiptStates, known(str(d['state']), RECEIPT_STATES)); }
  }

  // Human interventions, as the log records them. An approval is counted once per waiting id: the CLI and the controller can each record a grant.
  const granted = new Set<string>();
  const grantedOnReady = new Set<string>();
  let refused = 0;
  let forged = 0;
  let refusedOnReady = 0;
  let resumes = 0;
  let resumesOnReady = 0;
  let waited = 0;
  let planApprovals = 0;
  let requirementsApprovals = 0;
  for (const e of inWindow) {
    const d = dataOf(e);
    const onReady = e.sliceId !== undefined && ready.has(e.sliceId);
    if (e.type === 'approval.granted') {
      const key = `${e.sliceId ?? ''}\u0000${str(d['id']) ?? `seq${String(e.seq)}`}`;
      granted.add(key);
      if (onReady) grantedOnReady.add(key);
    } else if (e.type === 'approval.refused') {
      const reason = str(d['reason']);
      if (reason === 'bad_signature' || reason === 'key_unrecorded' || reason === 'scheme_downgrade') forged++;
      else { refused++; if (onReady) refusedOnReady++; }
    } else if (e.type === 'note' && d['kind'] === 'run.resumed') {
      resumes++;
      if (onReady) resumesOnReady++;
    } else if (e.type === 'approval.waiting' || e.type === 'decision.queued') waited++;
    else if (e.type === 'plan.approved') planApprovals++;
    else if (e.type === 'requirements.approved') requirementsApprovals++;
  }
  const onReadyInterventions = grantedOnReady.size + refusedOnReady + resumesOnReady;

  // Pack sizes, only if the log has pack.built events.
  const byRole: Record<string, PackRoleStats> = {};
  let packs = 0;
  let omissions = 0;
  let packBytes = 0;
  for (const e of inWindow) {
    if (e.type !== 'pack.built') continue;
    const d = dataOf(e);
    const bytes = typeof d['bytes'] === 'number' && Number.isFinite(d['bytes']) && d['bytes'] >= 0 ? d['bytes'] : null;
    if (bytes === null) continue;
    packs++;
    packBytes += bytes;
    if (Array.isArray(d['omitted']) && d['omitted'].length > 0) omissions++;
    const role = known(str(d['role']), ROLES);
    const cur = byRole[role];
    byRole[role] = cur ? { count: cur.count + 1, minBytes: Math.min(cur.minBytes, bytes), maxBytes: Math.max(cur.maxBytes, bytes) } : { count: 1, minBytes: bytes, maxBytes: bytes };
  }

  const readySlices = ready.size;
  const enough = readySlices >= MIN_READY_SLICES;
  return {
    schemaVersion: 1,
    basis: 'this project\'s run log only',
    window: { since: since ? since.toISOString() : null, firstEvent: times.length ? iso(Math.min(...times)) : null, lastEvent: times.length ? iso(Math.max(...times)) : null },
    log: {
      eventsRead: all.length, eventsInWindow: inWindow.length, corruptLines: input.corruptLines ?? 0, tornBytes: input.tornBytes ?? 0,
      unrecognisedEventTypes: all.filter((e) => !isKnownEventType(e.type)).length,
    },
    runs: { count: allRuns.size, finished: finishedRuns.size, unfinished },
    slices: { seen: sliceIds.size, readyForOwnerReview: readySlices, finalLabels },
    repairRounds: { total: repairTotal, slicesWithRepair: [...repairBySlice.values()].filter((n) => n > 0).length, onReadySlices: repairOnReady, sliceCountByRounds: roundsDistribution },
    checker: { results: checkerResults, rejected: checkerRejected, verdicts, findings: { total: findingsTotal, bySeverity: severities } },
    checks: { receipts, byState: receiptStates },
    stopReasons,
    interventions: {
      approvalsGranted: granted.size, approvalsRefused: refused, unsignedApprovalsIgnored: forged, resumes, itemsThatWaited: waited,
      planApprovals, requirementsApprovals, onReadySlices: onReadyInterventions, holds: 'not recorded',
    },
    packs: packs > 0 ? { built: packs, withOmissions: omissions, byRole } : null,
    sample: { readySlices, minimum: MIN_READY_SLICES, enough },
    averages: enough
      ? { repairRoundsPerReadySlice: round2(repairOnReady / readySlices), interventionsPerReadySlice: round2(onReadyInterventions / readySlices), meanPackBytes: packs > 0 ? Math.round(packBytes / packs) : null }
      : null,
  };
}
