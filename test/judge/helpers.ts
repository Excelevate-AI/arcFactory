import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmRetry } from '../rm-retry.ts';

const made: string[] = [];

/** A fresh real temp directory, removed by `cleanupTemp()` (call it from `after`). */
export function tempDir(prefix = 'arcf-judge-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export function cleanupTemp(): void {
  while (made.length > 0) rmRetry(made.pop()!);
}

/** A requirement id label and a hidden test that passes only when `src/add.js` adds. Used by the suite, controller and room tests. */
export const ADD_TEST_SOURCE = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
export const SUBTRACT_TEST_SOURCE = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/sub.js', null, 5, 3), 2); };\n";
