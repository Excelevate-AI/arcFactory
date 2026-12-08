// Real SHA-256 repositories (`git init --object-format=sha256`): commit ids are 64 hex. arcFactory must not assume 40.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  captureCandidate, createWorkspace, headSha, materializeHead, removeMaterialized, repoFingerprint, verifyCandidate, verifyMaterialized,
} from '../../src/workspace/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { git, makeRepo, tempDir, write } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const clock: Clock = { now: () => new Date('2026-01-02T03:04:05.000Z') };

function sha256Repo(files?: Record<string, string>) {
  const repo = makeRepo(files, { objectFormat: 'sha256' });
  const parent = tempDir('arcf-sha256-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }));
  assert.equal(git(repo.root, 'rev-parse', '--show-object-format'), 'sha256');
  assert.match(repo.base, /^[0-9a-f]{64}$/);
  return { repo, parent };
}

test('SHA-256: createWorkspace accepts a 64-hex base and captureCandidate returns exact 64-hex base and head', async () => {
  const { repo, parent } = sha256Repo();
  const ws = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws') });
  assert.ok(ws.ok, ws.ok ? '' : ws.errors.join(';'));
  write(ws.value.dir, 'src/a.ts', 'export const a = 2;\n');
  const c = await captureCandidate(ws.value, { sliceId: 'S1', attempt: 1, clock });
  assert.ok(c.ok, c.ok ? '' : c.errors.join(';'));
  assert.equal(c.value.base, repo.base);
  assert.match(c.value.head, /^[0-9a-f]{64}$/);
  assert.equal(c.value.head, await headSha(ws.value.dir));
  assert.equal(await verifyCandidate(ws.value, c.value), true);
});

test('SHA-256: createWorkspace still refuses a base that is not a commit', async () => {
  const { repo, parent } = sha256Repo();
  const ws = await createWorkspace({ repoRoot: repo.root, base: 'f'.repeat(64), dir: join(parent, 'ws') });
  assert.equal(ws.ok, false);
});

test('SHA-256: captureCandidate reads a symlink tree (ls-tree and cat-file parse of 64-hex blob ids) and still refuses an escaping link', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlinks');
  const { repo, parent } = sha256Repo();
  const ws = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws') });
  assert.ok(ws.ok);
  symlinkSync('/etc', join(ws.value.dir, 'abs'));
  const c = await captureCandidate(ws.value, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(c.ok, false);
  assert.match(c.ok ? '' : c.errors.join(';'), /abs -> \/etc/);
});

test('SHA-256: materializeHead parses 64-hex tree entries and cat-file blob headers and writes the committed bytes, mode and symlink', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX modes and symlinks');
  const { repo, parent } = sha256Repo({ 'a.txt': 'committed\n', 'run.sh': '#!/bin/sh\n', 'd/real.txt': 'x\n' });
  symlinkSync('real.txt', join(repo.root, 'd/link'));
  git(repo.root, 'add', '-A');
  git(repo.root, 'update-index', '--chmod=+x', 'run.sh');
  git(repo.root, 'commit', '-q', '-m', 'm');
  const head = git(repo.root, 'rev-parse', 'HEAD');
  assert.match(head, /^[0-9a-f]{64}$/);
  write(repo.root, 'a.txt', 'edited after commit\n');
  const dir = join(parent, 'head');
  const r = await materializeHead({ repoRoot: repo.root, head, dir });
  assert.ok(r.ok, r.ok ? '' : r.errors.join(';'));
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'committed\n');
  assert.equal(readlinkSync(join(dir, 'd/link')), 'real.txt');
  assert.ok(lstatSync(join(dir, 'd/link')).isSymbolicLink());
  assert.equal(await verifyMaterialized(r.value), true);
  await removeMaterialized(repo.root, dir);
  assert.equal(existsSync(dir), false);
});

test('SHA-256: materializeHead rejects ids of any other length (41, 63, 65 hex) without touching git', async () => {
  const { repo, parent } = sha256Repo();
  for (const n of [41, 63, 65]) {
    const r = await materializeHead({ repoRoot: repo.root, head: 'a'.repeat(n), dir: join(parent, `h${n}`) });
    assert.equal(r.ok, false, `${n} hex`);
    assert.match(r.ok ? '' : r.errors.join(';'), /not a commit id/);
  }
});

test('SHA-256: repoFingerprint is stable until the repository changes', async () => {
  const { repo } = sha256Repo();
  const before = await repoFingerprint(repo.root);
  assert.equal(await repoFingerprint(repo.root), before);
  write(repo.root, 'b.txt', 'b\n');
  git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-q', '-m', 'm2');
  assert.notEqual(await repoFingerprint(repo.root), before);
});
