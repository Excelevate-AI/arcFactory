import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { repoFingerprint } from '../../src/workspace/index.ts';
import { makeRepo, git, write, type TestRepo } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function repo(): TestRepo { const r = makeRepo(); cleanups.push(r.cleanup); return r; }

test('repoFingerprint is stable for an untouched repo', async () => {
  const r = repo();
  assert.equal(await repoFingerprint(r.root), await repoFingerprint(r.root));
});

test('repoFingerprint changes for every kind of base-repo mutation', async () => {
  const r = repo();
  const seen = new Set<string>([await repoFingerprint(r.root)]);
  const step = async (label: string, mutate: () => void) => {
    mutate();
    const f = await repoFingerprint(r.root);
    assert.equal(seen.has(f), false, `fingerprint did not change after: ${label}`);
    seen.add(f);
  };
  await step('untracked file', () => write(r.root, 'new.txt', 'x'));
  await step('edit untracked file', () => write(r.root, 'new.txt', 'y'));
  await step('modify tracked file', () => write(r.root, 'README.md', 'changed\n'));
  await step('modify tracked file again (same porcelain line)', () => write(r.root, 'README.md', 'changed again\n'));
  await step('tag', () => git(r.root, 'tag', 'v1'));
  await step('new branch ref', () => git(r.root, 'branch', 'other'));
  await step('stash', () => {
    // git 2.43 cannot stash in a SHA-256 repository ("Cannot save the current status"); a stash is a reflog on refs/stash, so make one by hand there.
    try { git(r.root, 'stash', 'push', '-u', '-q'); } catch { git(r.root, 'update-ref', '--create-reflog', '-m', 'manual stash', 'refs/stash', 'HEAD'); }
  });
  await step('commit', () => git(r.root, 'commit', '-q', '--allow-empty', '-m', 'c2'));
  await step('switch branch (same commit)', () => git(r.root, 'checkout', '-q', 'other'));
});
