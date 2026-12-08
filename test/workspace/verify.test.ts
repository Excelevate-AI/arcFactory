import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace, captureCandidate, verifyCandidate, type Workspace } from '../../src/workspace/index.ts';
import type { Candidate, Clock } from '../../src/domain/types.ts';
import { makeRepo, tempDir, git, write } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const clock: Clock = { now: () => new Date('2026-01-02T03:04:05.000Z') };

async function captured(): Promise<{ ws: Workspace; c: Candidate }> {
  const repo = makeRepo();
  const parent = tempDir('arcf-wsparent-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  const w = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws') });
  if (!w.ok) throw new Error('setup');
  write(w.value.dir, 'src/a.ts', 'v2\n');
  const c = await captureCandidate(w.value, { sliceId: 'S1', attempt: 1, clock });
  if (!c.ok) throw new Error('setup');
  return { ws: w.value, c: c.value };
}

test('verifyCandidate is true for an untouched captured candidate', async () => {
  const { ws, c } = await captured();
  assert.equal(await verifyCandidate(ws, c), true);
});

test('verifyCandidate goes false after a later edit, new file, or deletion', async () => {
  for (const mutate of [
    (ws: Workspace) => write(ws.dir, 'src/a.ts', 'edited later\n'),
    (ws: Workspace) => write(ws.dir, 'sneaky.txt', 'new'),
    (ws: Workspace) => unlinkSync(join(ws.dir, 'README.md')),
  ]) {
    const { ws, c } = await captured();
    mutate(ws);
    assert.equal(await verifyCandidate(ws, c), false);
  }
});

test('verifyCandidate goes false when HEAD moved to a different commit, even with a clean tree', async () => {
  const { ws, c } = await captured();
  git(ws.dir, '-c', 'user.name=M', '-c', 'user.email=m@x', 'commit', '-q', '--allow-empty', '-m', 'extra');
  assert.equal(await verifyCandidate(ws, c), false);
  git(ws.dir, 'reset', '-q', '--hard', c.head);
  assert.equal(await verifyCandidate(ws, c), true);
});

test('verifyCandidate is false once the workspace is gone', async () => {
  const { ws, c } = await captured();
  rmSync(ws.dir, { recursive: true, force: true });
  assert.equal(await verifyCandidate(ws, c), false);
});
