import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRun, resumeRun } from '../../src/recovery/index.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { git, writeIn } from '../controller/harness.ts';
import type { Project } from '../controller/harness.ts';
import { crashChild, eventsOf, finishingRunner, makeRecoveryProject, statusOf } from './faults.ts';

const short = (sha: string): string => sha.slice(0, 7);

/** A real bare remote with the repo's main pushed and fetched, so refs/remotes/origin/main exists. */
function withRemote(p: Project): { remote: string; cleanup: () => void } {
  const remote = join(realpathSync(mkdtempSync(join(tmpdir(), 'arcf-remote-'))), 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(p.repo.root, 'remote', 'add', 'origin', remote);
  git(p.repo.root, 'push', '-q', 'origin', 'main');
  git(p.repo.root, 'fetch', '-q', 'origin');
  return { remote, cleanup: () => rmSync(join(remote, '..'), { recursive: true, force: true }) };
}

test('history rewritten under a dead run: the base is no longer an ancestor, so the slice is blocked with reconcile text and nothing runs', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'workspace.intended' });
    git(p.repo.root, 'commit', '--amend', '-q', '-m', 'rewritten history', '--date', '2026-01-01T00:00:00Z');
    const rewritten = git(p.repo.root, 'rev-parse', 'HEAD');
    assert.notEqual(rewritten, p.repo.base);

    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'blocked');
    assert.equal(r.calls.maker.length, 0);
    assert.deepEqual(out.blockers.map((b) => [b.kind, b.stage, b.key]), [['drift', 'base', 'drift:base']]);
    assert.equal(out.blockers[0]?.what, `base ${short(p.repo.base)} frozen for slice S1 is no longer an ancestor of main (now ${short(rewritten)}); the repository history was rewritten after the run started`);
    assert.equal(out.safeNextAction, `Restore ${short(p.repo.base)} on main, or abandon this run and start slice S1 again from the current HEAD with "arcfactory run S1". Resume will not continue on a base that no longer exists in the branch.`);
    const decisions = eventsOf(p).filter((e) => e.type === 'decision.queued');
    assert.deepEqual(decisions.map((e) => e.data['id']), ['reconcile:drift:base']);
    assert.equal(eventsOf(p).filter((e) => e.type === 'run.finished').length, 0);
    assert.equal(statusOf(p).waiting.length, 1);
    assert.equal(p.store.inspectWriterLock().state, 'free');
    assert.equal((await inspectRun(p.deps())).state, 'blocked');
  } finally { p.cleanup(); }
});

test('the base branch merely moving forward does not matter: the frozen base is still an ancestor, so the run resumes', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'workspace.intended' });
    writeIn(p.repo.root, 'NOTES.md', 'later work\n');
    git(p.repo.root, 'add', '-A');
    git(p.repo.root, 'commit', '-q', '-m', 'later');
    const out = await resumeRun(p.deps({ runner: finishingRunner().runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'resumed');
    assert.equal(out.outcome?.candidate?.base, p.repo.base);
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});

test('a remote branch that moved since the slice was frozen blocks the slice until the owner reconciles it', async () => {
  const p = makeRecoveryProject();
  const remote = withRemote(p);
  try {
    crashChild(p, { crashAt: 'workspace.intended' });
    const frozen = eventsOf(p).find((e) => e.type === 'slice.frozen');
    assert.deepEqual(frozen?.data['remoteRefs'], { 'origin/main': p.repo.base });
    // a teammate pushes to origin/main from another clone; we fetch it
    const other = join(remote.remote, '..', 'teammate');
    execFileSync('git', ['clone', '-q', remote.remote, other]);
    writeIn(other, 'TEAM.md', 'teammate\n');
    git(other, 'add', '-A');
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'team'], { cwd: other });
    git(other, 'push', '-q', 'origin', 'main');
    git(p.repo.root, 'fetch', '-q', 'origin');
    const moved = git(p.repo.root, 'rev-parse', 'origin/main');

    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'blocked');
    assert.equal(r.calls.maker.length, 0);
    assert.deepEqual(out.blockers.map((b) => [b.kind, b.key]), [['drift', 'drift:origin/main']]);
    assert.equal(out.blockers[0]?.what, `remote ref origin/main moved from ${short(p.repo.base)} to ${short(moved)} after slice S1 was frozen`);
    assert.equal(out.safeNextAction, `Review what changed on origin/main, merge it into main or accept it, then start slice S1 again with "arcfactory run S1". Resume will not continue while the frozen base and origin/main disagree.`);
  } finally { remote.cleanup(); p.cleanup(); }
});
