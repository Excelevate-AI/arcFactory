import { rmSync } from 'node:fs';

const BUSY = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

/**
 * Remove a directory tree, retrying while Windows still holds it (a process that was just killed, antivirus).
 * `rmSync`'s own `maxRetries` does not cover the synchronous recursive path, so this loops itself.
 */
export function rmRetry(path: string, tries = 40, delayMs = 250): void {
  for (let i = 0; ; i++) {
    try { rmSync(path, { recursive: true, force: true }); return; } catch (e) {
      if (!BUSY.has((e as NodeJS.ErrnoException).code ?? '') || i >= tries - 1) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}
