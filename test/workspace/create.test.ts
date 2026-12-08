import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace, headSha, isClean } from '../../src/workspace/index.ts';
import { makeRepo, tempDir, git, write, type TestRepo } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function setup(): { repo: TestRepo; wsDir: string } {
  const repo = makeRepo();
  const parent = tempDir('arcf-wsparent-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  return { repo, wsDir: join(parent, 'ws') };
}

test('createWorkspace checks out exactly the base commit in a clean worktree', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: wsDir });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.base, repo.base);
  assert.equal(r.value.dir, wsDir);
  assert.equal(readFileSync(join(wsDir, 'README.md'), 'utf8'), 'hello\n');
  assert.equal(await headSha(wsDir), repo.base);
  assert.equal(await isClean(wsDir), true);
  assert.equal(git(repo.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});

test('createWorkspace pins the base even when the base branch later moves', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: wsDir });
  assert.equal(r.ok, true);
  git(repo.root, 'commit', '-q', '--allow-empty', '-m', 'later');
  assert.equal(await headSha(wsDir), repo.base);
  assert.equal(existsSync(join(wsDir, 'README.md')), true);
});

test('createWorkspace refuses an unknown base and leaves no directory behind', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: 'f'.repeat(40), dir: wsDir });
  assert.equal(r.ok, false);
  assert.equal(existsSync(wsDir), false);
});

test('createWorkspace refuses a base that is not a commit (a ref name or garbage)', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: 'not a sha; rm -rf /', dir: wsDir });
  assert.equal(r.ok, false);
});

test('createWorkspace resolves an abbreviated base to the full sha', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base.slice(0, 10), dir: wsDir });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value.base, repo.base);
});

test('createWorkspace refuses a non-empty existing directory', async () => {
  const { repo, wsDir } = setup();
  write(wsDir, 'junk.txt', 'x');
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: wsDir });
  assert.equal(r.ok, false);
  assert.equal(readFileSync(join(wsDir, 'junk.txt'), 'utf8'), 'x');
});

test('createWorkspace accepts an existing empty directory', async () => {
  const { repo, wsDir } = setup();
  mkdirSync(wsDir);
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: wsDir });
  assert.equal(r.ok, true);
});

test('createWorkspace refuses a dir inside the repository tree and does not dirty the repo', async () => {
  const { repo } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(repo.root, 'src', 'ws') });
  assert.equal(r.ok, false);
  assert.equal(await isClean(repo.root), true);
});

test('createWorkspace refuses a dir inside the private state dir', async () => {
  const { repo } = setup();
  const state = tempDir('arcf-state-');
  cleanups.push(() => rmSync(state, { recursive: true, force: true }));
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(state, 'runs', 'ws'), stateDir: state });
  assert.equal(r.ok, false);
  assert.equal(existsSync(join(state, 'runs')), false);
});

test('createWorkspace can put the worktree on a named branch at base', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: wsDir, branch: 'arcfactory/s1-a1' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.branch, 'arcfactory/s1-a1');
  assert.equal(git(wsDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'arcfactory/s1-a1');
  assert.equal(git(repo.root, 'rev-parse', 'arcfactory/s1-a1'), repo.base);
});

test('createWorkspace refuses a branch name that already exists', async () => {
  const { repo, wsDir } = setup();
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: wsDir, branch: 'main' });
  assert.equal(r.ok, false);
});
