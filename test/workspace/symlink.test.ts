// D18: a candidate may not contain a symlink that leaves the repository.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace, captureCandidate } from '../../src/workspace/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { fakeObjectId, makeRepo, tempDir, write, git } from './helpers.ts';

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

test('capture refuses a chain of links that is lexically inside but resolves above the root (N1), and a loop', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlinks');
  const ws = await open();
  write(ws.dir, 'src/a/ok.ts', 'x\n');
  symlinkSync('..', join(ws.dir, 'src/a/d'));
  symlinkSync('d/../../../..', join(ws.dir, 'src/a/e'));
  symlinkSync('l2', join(ws.dir, 'src/l1'));
  symlinkSync('l1', join(ws.dir, 'src/l2'));
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, false);
  const msg = r.ok ? '' : r.errors.join(';');
  assert.match(msg, /src\/a\/e -> d\/\.\.\/\.\.\/\.\.\/\.\./);
  assert.match(msg, /src\/l1 -> l2 \(loop\)/);
  assert.doesNotMatch(msg, /src\/a\/d ->/);
});

test('capture refuses a changed submodule pointer (gitlink, N2) and names its path; an ordinary change is unaffected', async () => {
  const ws = await open();
  write(ws.dir, 'src/ok.ts', 'x\n');
  mkdirSync(join(ws.dir, 'src/vendor')); // as a real submodule checkout would be; `git add -A` drops a gitlink whose directory is absent
  git(ws.dir, 'update-index', '--add', '--cacheinfo', `160000,${fakeObjectId(ws.dir, 'a')},src/vendor`);
  git(ws.dir, 'add', 'src/ok.ts');
  git(ws.dir, '-c', 'user.name=m', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'adds a submodule');
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(';'), /submodule.*src\/vendor/);
});

test('capture refuses a gitlink the maker only staged, even though `git add -A` would drop it (no directory behind it)', async () => {
  const ws = await open();
  write(ws.dir, 'src/ok.ts', 'x\n');
  git(ws.dir, 'update-index', '--add', '--cacheinfo', `160000,${fakeObjectId(ws.dir, 'b')},src/vendor`);
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(';'), /submodule.*src\/vendor/);
});
