// D18: a candidate may not contain a symlink that leaves the repository.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace, captureCandidate } from '../../src/workspace/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { makeRepo, tempDir, write } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const clock: Clock = { now: () => new Date('2026-01-02T03:04:05.000Z') };

async function open() {
  const repo = makeRepo();
  const parent = tempDir('arcf-wsparent-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws') });
  if (!r.ok) throw new Error(r.errors.join(';'));
  return r.value;
}

test('capture refuses an absolute symlink and a `..` escape, naming each path and target', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlinks');
  const ws = await open();
  write(ws.dir, 'src/ok.ts', 'x\n');
  symlinkSync('/etc/passwd', join(ws.dir, 'src/abs'));
  symlinkSync('../../../outside', join(ws.dir, 'src/up'));
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, false);
  const msg = r.ok ? '' : r.errors.join(';');
  assert.match(msg, /src\/abs -> \/etc\/passwd/);
  assert.match(msg, /src\/up -> \.\.\/\.\.\/\.\.\/outside/);
});

test('capture allows a relative symlink that stays inside the repository', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlinks');
  const ws = await open();
  write(ws.dir, 'src/real.ts', 'x\n');
  symlinkSync('real.ts', join(ws.dir, 'src/link.ts'));
  symlinkSync('../README.md', join(ws.dir, 'src/readme'));
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.ok(r.ok, r.ok ? '' : r.errors.join(';'));
});
