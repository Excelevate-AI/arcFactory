import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace, removeWorkspace, type Workspace } from '../../src/workspace/index.ts';
import { makeRepo, tempDir, git, write } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function open(branch?: string): Promise<{ root: string; ws: Workspace }> {
  const repo = makeRepo();
  const parent = tempDir('arcf-wsparent-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws'), ...(branch ? { branch } : {}) });
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error('setup');
  return { root: repo.root, ws: r.value };
}

test('removeWorkspace deletes the directory and unregisters the worktree, even with dirty files', async () => {
  const { root, ws } = await open();
  write(ws.dir, 'scratch.txt', 'dirty');
  const r = await removeWorkspace(ws);
  assert.equal(r.ok, true);
  assert.equal(existsSync(ws.dir), false);
  assert.equal(git(root, 'worktree', 'list', '--porcelain').includes('ws'), false);
});

test('removeWorkspace is idempotent', async () => {
  const { ws } = await open();
  assert.equal((await removeWorkspace(ws)).ok, true);
  assert.equal((await removeWorkspace(ws)).ok, true);
});

test('removeWorkspace works when a crash already deleted the directory', async () => {
  const { root, ws } = await open();
  rmSync(ws.dir, { recursive: true, force: true });
  assert.equal(git(root, 'worktree', 'list', '--porcelain').includes(ws.dir.replaceAll('\\', '/')), true, 'stale registration precondition');
  const r = await removeWorkspace(ws);
  assert.equal(r.ok, true);
  assert.equal(git(root, 'worktree', 'list', '--porcelain').includes('ws'), false);
});

test('a removed workspace dir can be reused for a new workspace', async () => {
  const { root, ws } = await open();
  await removeWorkspace(ws);
  const again = await createWorkspace({ repoRoot: root, base: ws.base, dir: ws.dir });
  assert.equal(again.ok, true);
});
