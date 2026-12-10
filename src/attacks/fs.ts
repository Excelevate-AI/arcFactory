import { rmSync } from 'node:fs';

/** Removes a temporary tree, retrying a few times while Windows still holds it. A failure to clean up is never an attack result. */
export function rmRetry(path: string, tries = 20, delayMs = 100): void {
  for (let i = 0; i < tries; i++) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}
