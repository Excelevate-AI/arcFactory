import { emit, notReady } from './state.ts';
import type { RunState } from './state.ts';

/** Thrown at a step boundary (or while awaiting an uncontrollable child) once the run's signal aborts. */
export class CancelledError extends Error {
  readonly where: string;
  readonly running: string[];
  constructor(where: string, running: string[] = []) {
    super(`cancelled while ${where}`);
    this.name = 'CancelledError';
    this.where = where;
    this.running = running;
  }
}

export function throwIfAborted(st: RunState, where: string): void {
  if (st.deps.signal?.aborted) throw new CancelledError(where);
}

/**
 * Wait for something the controller cannot stop (a runner call, a check process). If the signal aborts first, give up
 * waiting and report what may still be running; the late result is ignored.
 */
export function raceAbort<T>(st: RunState, work: Promise<T>, where: string, running: string): Promise<T> {
  const signal = st.deps.signal;
  if (!signal) return work;
  if (signal.aborted) { work.catch(() => {}); return Promise.reject(new CancelledError(where, [running])); }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError(where, [running]));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** AF-024: record the cancellation, keep whatever candidate exists and say what might still be running. */
export function recordCancellation(st: RunState, e: CancelledError): void {
  st.stopReason = 'cancelled';
  st.reasons.push(e.message);
  st.readiness = notReady([...st.reasons]);
  st.cancellation = { mightStillBeRunning: e.running, workspace: st.workspace?.dir ?? null };
  emit(st, 'run.cancelled', {
    where: e.where, candidateHead: st.candidate?.head ?? null, workspace: st.workspace?.dir ?? null,
    mightStillBeRunning: e.running, attempt: st.attempts,
  });
}
