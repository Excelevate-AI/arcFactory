import type { RunEvent } from '../domain/types.ts';

export type Located =
  | { kind: 'none'; runId: string }
  | { kind: 'finished'; runId: string }
  | { kind: 'open'; runId: string; sliceId: string; events: RunEvent[] };

/**
 * A run is open when its last lifecycle event is not `run.finished`, or when it finished only because it was
 * cancelled (AF-024: a cancelled run keeps its candidate and can be resumed) or because a policy gate or planned owner
 * stop is waiting for a human (`gate_open`: the approval is bound to this run and candidate, so it is this run that continues).
 */
function isOpen(events: readonly RunEvent[]): boolean {
  const last = [...events].reverse().find((e) => e.type === 'run.started' || e.type === 'run.finished');
  if (!last) return false;
  if (last.type === 'run.started') return true;
  return last.data['stopReason'] === 'cancelled' || last.data['stopReason'] === 'gate_open';
}

/** The named run, else the latest open run, else the latest run (finished), else none. */
export function locateRun(all: readonly RunEvent[], runId?: string): Located {
  const starts = all.filter((e) => e.type === 'run.started');
  const ids = [...new Set(starts.map((e) => e.runId))];
  const pick = runId !== undefined ? (ids.includes(runId) ? runId : undefined)
    : [...ids].reverse().find((id) => isOpen(all.filter((e) => e.runId === id))) ?? ids.at(-1);
  if (pick === undefined) return { kind: 'none', runId: runId ?? '' };
  const events = all.filter((e) => e.runId === pick);
  if (!isOpen(events)) return { kind: 'finished', runId: pick };
  return { kind: 'open', runId: pick, sliceId: events.find((e) => e.type === 'run.started')?.sliceId ?? '', events };
}

/** The newest run of `sliceId` that stopped at an open gate or planned owner stop, if it is still the one to continue. */
export function openGateRun(all: readonly RunEvent[], sliceId: string): string | null {
  const ids = [...new Set(all.filter((e) => e.type === 'run.started' && e.sliceId === sliceId).map((e) => e.runId))];
  const latest = ids.at(-1);
  if (latest === undefined) return null;
  const events = all.filter((e) => e.runId === latest);
  if (!isOpen(events)) return null;
  const last = [...events].reverse().find((e) => e.type === 'run.finished');
  return last?.data['stopReason'] === 'gate_open' ? latest : null;
}
