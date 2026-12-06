import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckDefinition, Clock } from '../../src/domain/types.ts';

export const HEAD = 'a'.repeat(40);
export const OTHER_HEAD = 'b'.repeat(40);

export function fixedClock(iso = '2026-01-01T00:00:00.000Z'): Clock {
  return { now: () => new Date(iso) };
}

export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'arcf-checks-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A check that runs a small node script through the real node binary. */
export function nodeCheck(id: string, script: string, over: Partial<CheckDefinition> = {}): CheckDefinition {
  return { id, kind: 'test', command: process.execPath, args: ['-e', script], timeoutMs: 10_000, required: true, ...over };
}
