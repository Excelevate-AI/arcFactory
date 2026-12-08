import fs from 'node:fs';
import path from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { systemClock } from '../domain/types.ts';
import type { Clock, RunEvent } from '../domain/types.ts';
import { EventLog } from './log.ts';
import { WriterLockFile } from './lock.ts';
import type { LockStatus, WriterLock, WriterLockInput } from './lock.ts';
import type { NewEvent } from './log.ts';
import { checkIntend, foldEffects, pendingOf } from './effects.ts';
import type { IntendInput, IntendOutcome, PendingEffect } from './effects.ts';

export interface RunStore {
  readonly dir: string;
  /** Bytes of torn tail discarded when the store was opened (0 = clean). */
  readonly repairedBytes: number;
  append(event: NewEvent): RunEvent;
  read(): Result<RunEvent[]>;
  readRun(runId: string): Result<RunEvent[]>;
  /** Persists effect.intended BEFORE the caller acts. Idempotent per key. */
  intend(input: IntendInput): Result<IntendOutcome>;
  confirm(idempotencyKey: string, data: Record<string, unknown>): Result<RunEvent>;
  markUnknown(idempotencyKey: string, data: Record<string, unknown>): Result<RunEvent>;
  /** Effects intended but not confirmed (unknown ones flagged) for resume to reconcile. */
  pendingEffects(): Result<PendingEffect[]>;
  /** AF-012: exclusive single-writer lock file in the state dir. A stale (dead pid) holder needs takeOverStale. */
  acquireWriterLock(input: WriterLockInput): Result<WriterLock>;
  inspectWriterLock(): LockStatus;
}

export function openRunStore(dir: string, clock: Clock = systemClock): Result<RunStore> {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return fail(`cannot create state directory ${dir}: ${(e as Error).message}`);
  }
  const log = new EventLog(path.join(dir, 'events.jsonl'), clock);
  const opened = log.open();
  if (!opened.ok) return opened;

  const read = (): Result<RunEvent[]> => {
    const l = log.load();
    return l.ok ? ok(l.value.events) : l;
  };
  const lock = new WriterLockFile(dir, log);
  const effects = () => {
    const r = read();
    return r.ok ? ok(foldEffects(r.value)) : r;
  };
  const resolve = (type: 'effect.confirmed' | 'effect.unknown', key: string, data: Record<string, unknown>): Result<RunEvent> => {
    const st = effects();
    if (!st.ok) return st;
    const s = st.value.get(key);
    if (!s) return fail(`no effect.intended recorded for idempotency key ${key}`);
    if (s.confirmation) {
      return type === 'effect.confirmed' ? ok(s.confirmation) : fail(`effect ${key} is already confirmed; it cannot become unknown`);
    }
    if (type === 'effect.unknown' && s.unknown) return ok(s.unknown);
    return ok(log.append({
      type, runId: s.intent.runId, idempotencyKey: key, data,
      ...(s.intent.sliceId !== undefined ? { sliceId: s.intent.sliceId } : {}),
      ...(s.intent.attempt !== undefined ? { attempt: s.intent.attempt } : {}),
    }));
  };
  return ok({
    dir,
    repairedBytes: log.repairedBytes,
    append: (e) => log.append(e),
    read,
    acquireWriterLock: (input) => lock.acquire(input),
    inspectWriterLock: () => lock.inspect(),
    intend(input) {
      const st = effects();
      if (!st.ok) return st;
      const existing = st.value.get(input.idempotencyKey);
      const check = checkIntend(input, existing);
      if (!check.ok) return check;
      if (existing?.confirmation) return ok({ alreadyConfirmed: true, confirmation: existing.confirmation });
      if (existing) return ok({ alreadyConfirmed: false, intent: existing.intent, resumed: true });
      const intent = log.append({
        type: 'effect.intended', runId: input.runId, idempotencyKey: input.idempotencyKey,
        ...(input.sliceId !== undefined ? { sliceId: input.sliceId } : {}),
        data: { kind: input.kind, target: input.target, data: input.data ?? {} },
      });
      return ok({ alreadyConfirmed: false, intent, resumed: false });
    },
    confirm: (key, data) => resolve('effect.confirmed', key, data),
    markUnknown: (key, data) => resolve('effect.unknown', key, data),
    pendingEffects() {
      const st = effects();
      return st.ok ? ok(pendingOf(st.value)) : st;
    },
    readRun(runId) {
      const r = read();
      return r.ok ? ok(r.value.filter((e) => e.runId === runId)) : r;
    },
  });
}

/** What a read-only look at a project's private state offers. Opening it never creates, repairs or locks anything. */
export interface RunLogReader {
  readonly dir: string;
  /** All events; a torn tail is ignored (never truncated); a corrupt line is an error. A missing log reads as []. */
  read(): Result<RunEvent[]>;
  inspectWriterLock(): LockStatus;
}

export function openRunLogReadOnly(dir: string, clock: Clock = systemClock): RunLogReader {
  const log = new EventLog(path.join(dir, 'events.jsonl'), clock);
  const lock = new WriterLockFile(dir, log);
  return {
    dir,
    read() {
      const l = log.load();
      return l.ok ? ok(l.value.events) : l;
    },
    inspectWriterLock: () => lock.inspect(),
  };
}
