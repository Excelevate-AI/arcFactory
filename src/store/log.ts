import fs from 'node:fs';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { Clock, EventType, RunEvent } from '../domain/types.ts';

export interface NewEvent {
  type: EventType;
  runId: string;
  sliceId?: string;
  attempt?: number;
  idempotencyKey?: string;
  data?: Record<string, unknown>;
}

/** Append-only JSONL file. Everything an acknowledged `append` wrote has been fsynced. */
export class EventLog {
  readonly file: string;
  readonly clock: Clock;
  /** Bytes of torn tail removed when this log was opened. */
  repairedBytes = 0;

  constructor(file: string, clock: Clock) {
    this.file = file;
    this.clock = clock;
  }

  /** Parse the file. A tail without a terminating newline is a torn write and is ignored (never an error). */
  load(): Result<{ events: RunEvent[]; validBytes: number; tornBytes: number }> {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(this.file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ok({ events: [], validBytes: 0, tornBytes: 0 });
      return fail(`cannot read run log ${this.file}: ${(e as Error).message}`);
    }
    const lastNl = buf.lastIndexOf(0x0a);
    const validBytes = lastNl + 1;
    const tornBytes = buf.length - validBytes;
    const events: RunEvent[] = [];
    if (validBytes > 0) {
      const lines = buf.subarray(0, lastNl).toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const where = `run log ${this.file} line ${i + 1}`;
        let parsed: unknown;
        try {
          parsed = JSON.parse(lines[i] as string);
        } catch {
          return fail(`${where} is corrupt (not valid JSON); refusing to skip it`);
        }
        const ev = parsed as Partial<RunEvent> | null;
        if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || typeof ev.runId !== 'string' || typeof ev.ts !== 'string') {
          return fail(`${where} is corrupt (not a run event)`);
        }
        if (ev.seq !== i + 1) return fail(`${where} has seq ${String(ev.seq)}, expected ${i + 1} (gap or duplicate)`);
        events.push(ev as RunEvent);
      }
    }
    return ok({ events, validBytes, tornBytes });
  }

  /** Load, and cut a torn tail so the next append starts on a clean line. */
  open(): Result<RunEvent[]> {
    const loaded = this.load();
    if (!loaded.ok) return loaded;
    if (loaded.value.tornBytes > 0) {
      const fd = fs.openSync(this.file, 'r+');
      try {
        fs.ftruncateSync(fd, loaded.value.validBytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.repairedBytes = loaded.value.tornBytes;
    }
    return ok(loaded.value.events);
  }

  /** Throws only on programmer error (bad event) or I/O failure; a corrupt log yields a thrown Error too. */
  append(input: NewEvent): RunEvent {
    if (typeof input.runId !== 'string' || input.runId === '') throw new TypeError('append: runId is required');
    if (input.type.startsWith('effect.') && !input.idempotencyKey) throw new TypeError(`append: ${input.type} requires idempotencyKey`);
    const loaded = this.open();
    if (!loaded.ok) throw new Error(loaded.errors.join('; '));
    const event: RunEvent = {
      seq: loaded.value.length + 1,
      ts: this.clock.now().toISOString(),
      type: input.type,
      runId: input.runId,
      ...(input.sliceId !== undefined ? { sliceId: input.sliceId } : {}),
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      data: input.data ?? {},
    };
    const fd = fs.openSync(this.file, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(event) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return event;
  }
}
