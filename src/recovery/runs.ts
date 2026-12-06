import type { RunEvent } from '../domain/types.ts';

export type Located =
  | { kind: 'none'; runId: string }
  | { kind: 'finished'; runId: string }
  | { kind: 'open'; runId: string; sliceId: string; events: RunEvent[] };

/**
 * A run is open when its last lifecycle event is not `run.finished`, or when it finished only because it was
 * cancelled (AF-024: a cancelled run keeps its candidate and can be resumed).
 */
function isOpen(events: readonly RunEvent[]): boolean {
  const last = [...events].reverse().find((e) => e.type === 'run.started' || e.type === 'run.finished');
  if (!last) return false;
  if (last.type === 'run.started') return true;
  return last.data['stopReason'] === 'cancelled';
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
