import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { rmRetry } from '../rm-retry.ts';

/** A fresh temp directory, removed when the test ends. */
export function tempDir(t: TestContext, prefix = 'af-seal-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmRetry(dir));
  return dir;
}
