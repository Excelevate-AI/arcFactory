// A tolerant reader of the run log for `arcfactory stats`. The strict reader (`openRunLogReadOnly`) refuses a log with a corrupt line, which is
// right for the controller and wrong for a report whose job is to say what the log holds. This one counts what it cannot read and carries on.
// It never writes, repairs or truncates anything.
import type { EventType, RunEvent } from '../domain/types.ts';

export const KNOWN_EVENT_TYPES = [
  'run.started', 'run.finished', 'run.cancelled', 'plan.proposed', 'plan.approved', 'plan.invalidated', 'requirements.approved', 'judge.suite.approved',
  'slice.admitted', 'slice.frozen', 'slice.label', 'effect.intended', 'effect.confirmed', 'effect.unknown', 'role.invoked', 'role.result',
  'candidate.captured', 'candidate.invalidated', 'check.receipt', 'checker.result', 'repair.requested', 'approval.granted', 'approval.refused',
  'approval.waiting', 'decision.queued', 'assumption.recorded', 'packet.generated', 'packet.exported', 'release.presented', 'lock.acquired',
  'lock.released', 'key.created', 'signing.key.created', 'signing.scheme.selected', 'boundary.receipt', 'pack.built', 'note', 'owner.note', 'role.usage',
] as const satisfies readonly EventType[];
const KNOWN: ReadonlySet<string> = new Set(KNOWN_EVENT_TYPES);
export const isKnownEventType = (t: string): boolean => KNOWN.has(t);

export interface ParsedLog {
  events: RunEvent[];
  /** Lines that are not JSON, or are JSON that is not an event (no string `type`, `runId` and `ts`). */
  corruptLines: number;
  /** Bytes after the last newline: a write that was cut short. Ignored, as the strict reader ignores it. */
  tornBytes: number;
}

export function parseLogTolerant(text: string): ParsedLog {
  const lastNl = text.lastIndexOf('\n');
  const tornBytes = Buffer.byteLength(text.slice(lastNl + 1));
  const events: RunEvent[] = [];
  let corruptLines = 0;
  if (lastNl < 0) return { events, corruptLines, tornBytes };
  for (const line of text.slice(0, lastNl).split('\n')) {
    const body = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (body.trim() === '') continue;
    let v: unknown;
    try { v = JSON.parse(body); } catch { corruptLines++; continue; }
    const e = v as Partial<RunEvent> | null;
    if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.type !== 'string' || typeof e.runId !== 'string' || typeof e.ts !== 'string') { corruptLines++; continue; }
    events.push(e as RunEvent);
  }
  return { events, corruptLines, tornBytes };
}
