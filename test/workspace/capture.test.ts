import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, unlinkSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspace, captureCandidate, headSha, isClean, type Workspace } from '../../src/workspace/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { makeRepo, tempDir, git, write } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const clock: Clock = { now: () => new Date('2026-01-02T03:04:05.000Z') };

async function open(files?: Record<string, string>): Promise<{ root: string; base: string; ws: Workspace }> {
  const repo = makeRepo(files);
  const parent = tempDir('arcf-wsparent-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws') });
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error('setup');
  return { root: repo.root, base: repo.base, ws: r.value };
}

test('captureCandidate commits edits, additions and deletions and reports exact identity', async () => {
  const { base, ws } = await open();
  write(ws.dir, 'src/a.ts', 'export const a = 2;\n');
  write(ws.dir, 'src/new dir/b.ts', 'export const b = 1;\n');
  unlinkSync(join(ws.dir, 'README.md'));

  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const c = r.value;
  assert.equal(c.sliceId, 'S1');
  assert.equal(c.attempt, 1);
  assert.equal(c.base, base);
  assert.equal(c.head, await headSha(ws.dir));
  assert.notEqual(c.head, base);
  assert.deepEqual(c.changedPaths, ['README.md', 'src/a.ts', 'src/new dir/b.ts']);
  assert.equal(c.capturedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(await isClean(ws.dir), true);
  assert.equal(git(ws.dir, 'rev-parse', `${c.head}^`), base);
});

test('captureCandidate returns no_changes instead of an empty candidate', async () => {
  const { ws } = await open();
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.deepEqual(r, { ok: false, errors: ['no_changes'] });
});

test('captureCandidate leaves .gitignore-d files out', async () => {
  const { ws } = await open({ '.gitignore': 'dist/\n*.log\n', 'a.txt': '1\n' });
  write(ws.dir, 'dist/out.js', 'x');
  write(ws.dir, 'debug.log', 'x');
  write(ws.dir, 'a.txt', '2\n');
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.value.changedPaths, ['a.txt']);
});

test('only ignored files changed counts as no_changes', async () => {
  const { ws } = await open({ '.gitignore': 'dist/\n', 'a.txt': '1\n' });
  write(ws.dir, 'dist/out.js', 'x');
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, false);
});

test('a second capture after more edits is a different candidate, still measured from base', async () => {
  const { base, ws } = await open();
  write(ws.dir, 'src/a.ts', 'v2\n');
  const first = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  write(ws.dir, 'src/c.ts', 'c\n');
  const second = await captureCandidate(ws, { sliceId: 'S1', attempt: 2, clock });
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.notEqual(first.value.head, second.value.head);
  assert.equal(second.value.base, base);
  assert.deepEqual(first.value.changedPaths, ['src/a.ts']);
  assert.deepEqual(second.value.changedPaths, ['src/a.ts', 'src/c.ts']);
});

test('capture is deterministic: same content and clock on two workspaces gives the same head', async () => {
  const a = await open();
  write(a.ws.dir, 'x.txt', 'same\n');
  const ca = await captureCandidate(a.ws, { sliceId: 'S1', attempt: 1, clock });
  await new Promise((r) => setTimeout(r, 1100)); // wall clock moves on; the injected clock does not
  const parent = tempDir('arcf-wsparent-');
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  const w2 = await createWorkspace({ repoRoot: a.root, base: a.base, dir: join(parent, 'ws2') });
  assert.equal(w2.ok, true);
  if (!w2.ok) return;
  write(w2.value.dir, 'x.txt', 'same\n');
  const cb = await captureCandidate(w2.value, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(ca.ok && cb.ok, true);
  if (ca.ok && cb.ok) assert.equal(ca.value.head, cb.value.head);
});

test('capture uses the fixed arcFactory identity, ignores gpg config and failing hooks', async () => {
  const { root, ws } = await open();
  git(root, 'config', 'commit.gpgsign', 'true');
  git(root, 'config', 'gpg.program', 'definitely-not-a-program');
  write(root, '.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n');
  chmodSync(join(root, '.git/hooks/pre-commit'), 0o755);
  write(root, '.git/hooks/commit-msg', '#!/bin/sh\nexit 1\n');
  chmodSync(join(root, '.git/hooks/commit-msg'), 0o755);
  write(root, '.git/hooks/post-commit', '#!/bin/sh\ntouch "$(git rev-parse --show-toplevel)/hook-ran"\n');
  chmodSync(join(root, '.git/hooks/post-commit'), 0o755);
  write(ws.dir, 'x.txt', '1\n');
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock, message: 'custom message' });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(existsSync(join(ws.dir, 'hook-ran')), false, 'post-commit hook must not run');
  assert.equal(git(ws.dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s', r.value.head), 'arcFactory <arcfactory@localhost>|arcFactory <arcfactory@localhost>|custom message');
});

test('maker commits of its own: head and changedPaths come from base..head, not from a new commit', async () => {
  const { base, ws } = await open();
  write(ws.dir, 'src/a.ts', 'by maker\n');
  git(ws.dir, 'add', '-A');
  git(ws.dir, '-c', 'user.name=Maker', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'maker commit');
  const makerHead = git(ws.dir, 'rev-parse', 'HEAD');
  write(ws.dir, 'late.txt', 'uncommitted\n');

  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.base, base);
  assert.equal(git(ws.dir, 'rev-parse', `${r.value.head}^`), makerHead);
  assert.deepEqual(r.value.changedPaths, ['late.txt', 'src/a.ts']);

  const onlyCommits = await open();
  write(onlyCommits.ws.dir, 'm.txt', '1\n');
  git(onlyCommits.ws.dir, 'add', '-A');
  git(onlyCommits.ws.dir, '-c', 'user.name=Maker', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'm');
  const mh = git(onlyCommits.ws.dir, 'rev-parse', 'HEAD');
  const r2 = await captureCandidate(onlyCommits.ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r2.ok && r2.value.head, mh);
});

test('maker commit that nets out to no change against base is no_changes', async () => {
  const { ws } = await open();
  write(ws.dir, 'src/a.ts', 'changed\n');
  git(ws.dir, 'add', '-A');
  git(ws.dir, '-c', 'user.name=M', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'one');
  git(ws.dir, '-c', 'user.name=M', '-c', 'user.email=m@x', 'revert', '--no-edit', 'HEAD');
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.deepEqual(r, { ok: false, errors: ['no_changes'] });
});

test('a maker that rewrote history away from base cannot produce a candidate', async () => {
  const { ws } = await open();
  const tree = execFileSync('git', ['mktree'], { cwd: ws.dir, input: '', encoding: 'utf8' }).trim();
  const root = git(ws.dir, '-c', 'user.name=M', '-c', 'user.email=m@x', 'commit-tree', tree, '-m', 'rogue root');
  git(ws.dir, 'checkout', '-q', '--detach', root);
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.errors[0]!, /descend/);
});

test('renames list both the old and new path', async () => {
  const { ws } = await open();
  git(ws.dir, 'mv', 'README.md', 'DOCS.md');
  const r = await captureCandidate(ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.value.changedPaths, ['DOCS.md', 'README.md']);
});
