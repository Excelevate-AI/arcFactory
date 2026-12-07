import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, existsSync, readlinkSync, lstatSync, symlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { materializeHead, removeMaterialized, symlinkEscapes, unsafeSymlinks, verifyMaterialized } from '../../src/workspace/index.ts';
import { makeRepo, tempDir, git, write } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function repoWith(files: Record<string, string>) {
  const repo = makeRepo(files);
  const parent = tempDir('arcf-mat-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  return { repo, dir: join(parent, 'head') };
}

test('materializeHead writes exactly the committed bytes: no ignored, untracked or later-edited file reaches it', async () => {
  const { repo, dir } = repoWith({ '.gitignore': 'ignored.txt\n', 'a.txt': 'committed\n' });
  write(repo.root, 'ignored.txt', 'only in the working tree\n');
  write(repo.root, 'untracked.txt', 'untracked\n');
  write(repo.root, 'a.txt', 'edited after commit\n');
  const r = await materializeHead({ repoRoot: repo.root, head: repo.base, dir });
  assert.ok(r.ok, r.ok ? '' : r.errors.join(';'));
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'committed\n');
  assert.equal(existsSync(join(dir, 'ignored.txt')), false);
  assert.equal(existsSync(join(dir, 'untracked.txt')), false);
  assert.equal(r.ok && r.value.head, repo.base);
});

test('materializeHead applies no smudge filter or attribute: committed bytes are written raw', async (t) => {
  if (process.platform === 'win32') return t.skip('needs sed');
  const { repo, dir } = repoWith({ 'f.txt': 'done\n', '.gitattributes': '* filter=mangle text eol=crlf export-ignore\n' });
  git(repo.root, 'config', 'filter.mangle.smudge', 'sed s/done/nope/');
  git(repo.root, 'config', 'core.autocrlf', 'true');
  const r = await materializeHead({ repoRoot: repo.root, head: repo.base, dir });
  assert.ok(r.ok);
  assert.equal(readFileSync(join(dir, 'f.txt'), 'utf8'), git(repo.root, 'cat-file', 'blob', `${repo.base}:f.txt`) + '\n');
});

test('materializeHead keeps the executable bit and an internal relative symlink', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX modes');
  const { repo, dir } = repoWith({ 'run.sh': '#!/bin/sh\n', 'd/real.txt': 'x\n' });
  symlinkSync('real.txt', join(repo.root, 'd/link'));
  git(repo.root, 'add', '-A');
  git(repo.root, 'update-index', '--chmod=+x', 'run.sh');
  git(repo.root, 'commit', '-q', '-m', 'm');
  const head = git(repo.root, 'rev-parse', 'HEAD');
  const r = await materializeHead({ repoRoot: repo.root, head, dir });
  assert.ok(r.ok);
  assert.ok((statSync(join(dir, 'run.sh')).mode & 0o111) !== 0);
  assert.ok(lstatSync(join(dir, 'd/link')).isSymbolicLink());
  assert.equal(readlinkSync(join(dir, 'd/link')), 'real.txt');
});

test('materializeHead refuses a symlink that points outside the tree and leaves nothing behind', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlinks');
  const { repo, dir } = repoWith({ 'a.txt': 'x\n' });
  symlinkSync('/etc', join(repo.root, 'abs'));
  git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-q', '-m', 'm');
  const r = await materializeHead({ repoRoot: repo.root, head: git(repo.root, 'rev-parse', 'HEAD'), dir });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(';'), /abs.*outside the repository/);
  assert.equal(existsSync(dir), false);
});

test('materializeHead refuses a directory inside the repository and an unknown commit', async () => {
  const { repo, dir } = repoWith({ 'a.txt': 'x\n' });
  assert.equal((await materializeHead({ repoRoot: repo.root, head: repo.base, dir: join(repo.root, 'inside') })).ok, false);
  assert.equal((await materializeHead({ repoRoot: repo.root, head: 'f'.repeat(40), dir })).ok, false);
});

test('symlinkEscapes: relative targets inside the tree are allowed; absolute and .. escapes are not', () => {
  assert.equal(symlinkEscapes('a/link', 'x.txt'), false);
  assert.equal(symlinkEscapes('a/link', '../b/x.txt'), false);
  assert.equal(symlinkEscapes('a/link', '../../x'), true);
  assert.equal(symlinkEscapes('link', '..'), true);
  assert.equal(symlinkEscapes('link', '/etc/passwd'), true);
  assert.equal(symlinkEscapes('link', 'C:\\x'), true);
  assert.equal(symlinkEscapes('link', ''), true);
});

test('materializeHead refuses a chain of in-tree symlinks that resolves above the root and leaves nothing behind', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlinks');
  const { repo, dir } = repoWith({ 'a/x.txt': 'x\n' });
  symlinkSync('..', join(repo.root, 'a/d'));
  symlinkSync('d/../../../..', join(repo.root, 'a/e'));
  git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-q', '-m', 'm');
  const r = await materializeHead({ repoRoot: repo.root, head: git(repo.root, 'rev-parse', 'HEAD'), dir });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(';'), /a\/e.*outside the repository/);
  assert.equal(existsSync(dir), false);
});

test('unsafeSymlinks follows chains with bounded hops: escapes and loops are refused, inside and dangling links are not', () => {
  const m = (o: Record<string, string>) => new Map(Object.entries(o));
  assert.deepEqual(unsafeSymlinks(m({ 'a/d': '..', 'a/e': 'd/../../../..' })).map((b) => b.path), ['a/e']);
  assert.deepEqual(unsafeSymlinks(m({ 'a/d': '..', 'a/e': 'd/x', 'f': 'a/e' })), []);
  assert.deepEqual(unsafeSymlinks(m({ x: 'y', y: 'x' })).map((b) => b.reason), ['loop', 'loop']);
  assert.deepEqual(unsafeSymlinks(m({ x: 'missing/file' })), []);
  assert.deepEqual(unsafeSymlinks(m({ 'a/d': '/etc', 'b': 'a/d/passwd' })).map((b) => b.path), ['a/d', 'b']);
  assert.deepEqual(unsafeSymlinks(m({ 'a/up': '../..', 'b': 'a/up' })).map((b) => b.path).sort(), ['a/up', 'b']);
});

test('verifyMaterialized notices an edited file, a moved HEAD, and removeMaterialized unregisters the worktree', async () => {
  const { repo, dir } = repoWith({ 'a.txt': 'x\n' });
  const r = await materializeHead({ repoRoot: repo.root, head: repo.base, dir });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(await verifyMaterialized(r.value), true);
  assert.match(git(dir, 'rev-parse', 'HEAD'), /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
  write(dir, 'a.txt', 'changed\n');
  assert.equal(await verifyMaterialized(r.value), false);
  write(dir, 'a.txt', 'x\n');
  assert.equal(await verifyMaterialized(r.value), true);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'moved');
  assert.equal(await verifyMaterialized(r.value), false);
  assert.equal((await removeMaterialized(repo.root, dir)).ok, true);
  assert.equal(existsSync(dir), false);
  assert.doesNotMatch(git(repo.root, 'worktree', 'list'), /arcf-mat-/);
});

test('a materialized worktree cannot move refs of the shared repository', async () => {
  const { repo, dir } = repoWith({ 'a.txt': 'x\n' });
  const r = await materializeHead({ repoRoot: repo.root, head: repo.base, dir });
  assert.ok(r.ok);
  assert.throws(() => git(dir, 'branch', 'pwned'));
  assert.equal(git(repo.root, 'branch', '--list', 'pwned'), '');
});
