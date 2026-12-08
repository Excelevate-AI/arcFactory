import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { EventLog } from './log.ts';

export interface WriterLockInput {
  runId: string;
  owner: string;
  /** Defaults to this process. Recorded so other processes can tell whether the holder is still alive. */
  pid?: number;
  /** Take the lock from a holder whose pid is gone on this host. Never overrides a live holder. */
  takeOverStale?: boolean;
}

export interface LockHolder { runId: string; owner: string; pid: number; host: string; acquiredAt: string; token: string }

export type LockStatus =
  | { state: 'free' }
  | { state: 'held'; holder: LockHolder }
  | { state: 'stale'; holder: LockHolder }
  | { state: 'unreadable'; error: string };

export interface WriterLock {
  readonly holder: LockHolder;
  /** Idempotent. Removes the lock only while this handle still owns it. */
  release(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function describe(h: LockHolder): string {
  return `owner "${h.owner}" (run ${h.runId}, pid ${h.pid} on ${h.host}, since ${h.acquiredAt})`;
}

export class WriterLockFile {
  readonly file: string;
  readonly log: EventLog;
  constructor(dir: string, log: EventLog) {
    this.file = path.join(dir, 'writer.lock');
    this.log = log;
  }

  private read(): Result<LockHolder | null> {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ok(null);
      return fail(`writer lock ${this.file} is unreadable: ${(e as Error).message}`);
    }
    try {
      const h = JSON.parse(raw) as LockHolder;
      if (typeof h.pid !== 'number' || typeof h.owner !== 'string' || typeof h.runId !== 'string' || typeof h.token !== 'string') throw new Error('missing fields');
      return ok(h);
    } catch {
      return fail(`writer lock ${this.file} is unreadable (not a lock record); remove it by hand only after confirming no run is active`);
    }
  }

  inspect(): LockStatus {
    const r = this.read();
    if (!r.ok) return { state: 'unreadable', error: r.errors.join('; ') };
    if (r.value === null) return { state: 'free' };
    return { state: this.isStale(r.value) ? 'stale' : 'held', holder: r.value };
  }

  private isStale(h: LockHolder): boolean {
    return h.host === os.hostname() && !pidAlive(h.pid);
  }

  acquire(input: WriterLockInput): Result<WriterLock> {
    const holder: LockHolder = {
      runId: input.runId, owner: input.owner, pid: input.pid ?? process.pid,
      host: os.hostname(), acquiredAt: this.log.clock.now().toISOString(), token: randomUUID(),
    };
    let previous: LockHolder | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.file, JSON.stringify(holder) + '\n', { flag: 'wx' });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return fail(`cannot create writer lock ${this.file}: ${(e as Error).message}`);
        const current = this.read();
        if (!current.ok) return current;
        if (current.value === null) continue; // released between our create and read; retry
        if (!this.isStale(current.value)) {
          return fail(`writer lock is held by ${describe(current.value)}; only one writer may own this project's run state`);
        }
        if (!input.takeOverStale) {
          return fail(`stale writer lock: ${describe(current.value)} is no longer running; pass takeOverStale:true to take it over`);
        }
        const again = this.read();
        if (!again.ok || again.value?.token !== current.value.token) continue; // someone else changed it; re-evaluate
        previous = current.value;
        fs.rmSync(this.file, { force: true });
      }
      if (attempt === 1) return fail(`could not acquire writer lock ${this.file}: contention`);
    }
    this.log.append({
      type: 'lock.acquired', runId: input.runId,
      data: {
        owner: input.owner, pid: holder.pid, takeover: previous !== null,
        ...(previous ? { previous: { runId: previous.runId, owner: previous.owner, pid: previous.pid } } : {}),
      },
    });
    let released = false;
    return ok({
      holder,
      release: () => {
        if (released) return;
        released = true;
        const cur = this.read();
        if (!cur.ok || cur.value?.token !== holder.token) return;
        fs.rmSync(this.file, { force: true });
        this.log.append({ type: 'lock.released', runId: input.runId, data: { owner: input.owner } });
      },
    });
  }
}
