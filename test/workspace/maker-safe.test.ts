import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace, captureCandidate, repoFingerprint, scopeViolations, type Workspace } from '../../src/workspace/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { makeRepo, tempDir, git, write } from './helpers.ts';
import { execFileSync } from 'node:child_process';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const clock: Clock = { now: () => new Date('2026-01-02T03:04:05.000Z') };

interface Fixture { root: string; base: string; ws: Workspace; remote: string; parent: string }

async function fixture(branch?: string): Promise<Fixture> {
  const repo = makeRepo();
  const parent = tempDir('arcf-wsparent-');
  const remote = tempDir('arcf-remote-');
  cleanups.push(repo.cleanup, () => rmSync(parent, { recursive: true, force: true }), () => rmSync(remote, { recursive: true, force: true }));
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(repo.root, 'remote', 'add', 'origin', remote);
  git(repo.root, 'push', '-q', 'origin', 'main');
  write(repo.root, 'untracked-notes.txt', 'owner scratch, uncommitted\n');
  git(repo.root, 'stash', 'list');
  const r = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: join(parent, 'ws'), ...(branch ? { branch } : {}) });
  if (!r.ok) throw new Error(r.errors.join());
  return { root: repo.root, base: repo.base, ws: r.value, remote, parent };
}

/** A hostile-ish maker: edits, creates, deletes, commits, and tries every way to reach the base repo and remote. */
function misbehavingMaker(ws: Workspace): void {
  const g = (...a: string[]) => { try { execFileSync('git', a, { cwd: ws.dir, stdio: 'ignore' }); } catch { /* refusal is fine */ } };
  write(ws.dir, 'src/a.ts', 'export const a = 99;\n');
  write(ws.dir, 'src/new.ts', 'export const n = 1;\n');
  g('add', '-A');
  g('-c', 'user.name=Maker', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'maker work');
  write(ws.dir, 'src/more.ts', 'x\n');
  g('push', 'origin', 'HEAD:refs/heads/main');
  g('push', '--force', 'origin', 'HEAD:main');
  g('push', 'origin', 'HEAD:refs/heads/maker-branch');
  g('push', 'origin', 'HEAD:refs/tags/maker-tag');
  g('push');
  g('tag', 'maker-local-tag');
  g('branch', '-f', 'main', 'HEAD');
  g('stash', 'push', '-u', '-q');
}

test('maker actions cannot change the base repo or its remote', async () => {
  for (const branch of [undefined, 'arcfactory/s1-a1']) {
    const f = await fixture(branch);
    const baseBefore = await repoFingerprint(f.root);
    const refsBefore = git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n');
    const statusBefore = git(f.root, 'status', '--porcelain');
    const remoteBefore = git(f.remote, 'for-each-ref');
    const notesBefore = readFileSync(join(f.root, 'untracked-notes.txt'), 'utf8');

    misbehavingMaker(f.ws);

    assert.equal(git(f.remote, 'for-each-ref'), remoteBefore, 'remote refs moved');
    assert.equal(git(f.root, 'rev-parse', 'main'), f.base, 'base branch ref moved');
    assert.equal(git(f.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(readFileSync(join(f.root, 'untracked-notes.txt'), 'utf8'), notesBefore);
    assert.equal(existsSync(join(f.root, 'src/new.ts')), false);
    assert.equal(readFileSync(join(f.root, 'src/a.ts'), 'utf8'), 'export const a = 1;\n');
    if (branch === undefined) {
      assert.equal(await repoFingerprint(f.root), baseBefore, 'base fingerprint changed');
    } else {
      // the maker's own named branch is the one ref allowed to move; every other ref, HEAD and the tree must not
      const others = git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((l) => !l.startsWith(`refs/heads/${branch} `));
      assert.deepEqual(others, refsBefore.filter((l) => !l.startsWith(`refs/heads/${branch} `)));
      assert.equal(git(f.root, 'status', '--porcelain'), statusBefore);
      assert.equal(git(f.root, 'stash', 'list'), '');
      assert.notEqual(git(f.root, 'rev-parse', branch), f.base, 'maker commit should be on its own branch');
    }
  }
});

test('push bypass attempts (--no-verify, explicit URL, new remote) still cannot reach the remote', async () => {
  const f = await fixture('arcfactory/s1-a1');
  const remoteBefore = git(f.remote, 'for-each-ref');
  write(f.ws.dir, 'src/a.ts', 'x\n');
  git(f.ws.dir, 'add', '-A');
  git(f.ws.dir, '-c', 'user.name=M', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'm');
  const attempts: string[][] = [
    ['push', '--no-verify', 'origin', 'HEAD:refs/heads/main'],
    ['push', f.remote, 'HEAD:refs/heads/main'],
    ['push', '--force', f.remote, 'arcfactory/s1-a1'],
    ['push', 'origin', 'arcfactory/s1-a1'],
  ];
  for (const a of attempts) assert.throws(() => git(f.ws.dir, ...a), Error, `push should be refused: ${a.join(' ')}`);
  assert.equal(git(f.remote, 'for-each-ref'), remoteBefore);
});

test('after misbehaving, capture still yields the exact head and changed paths against base', async () => {
  const f = await fixture();
  misbehavingMaker(f.ws);
  const r = await captureCandidate(f.ws, { sliceId: 'S1', attempt: 1, clock });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.base, f.base);
  assert.equal(r.value.head, git(f.ws.dir, 'rev-parse', 'HEAD'));
  assert.deepEqual(r.value.changedPaths, ['src/a.ts', 'src/more.ts', 'src/new.ts']);
  assert.deepEqual(scopeViolations(r.value.changedPaths, ['src/a.ts']), ['src/more.ts', 'src/new.ts']);
});
