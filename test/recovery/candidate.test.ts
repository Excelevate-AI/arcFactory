import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resumeRun } from '../../src/recovery/index.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { workspaceDirFor } from '../../src/controller/index.ts';
import { git, writeIn } from '../controller/harness.ts';
import { crashChild, eventsOf, finishingRunner, makeRecoveryProject, statusOf, worktreesFor } from './faults.ts';

test('a maker killed mid-work leaves partial files: they are preserved on a private ref, the worktree is reset, and the maker runs again once', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'never', makerCrashes: true });
    const dir = workspaceDirFor(p.stateDir, 'run-1', 1);
    assert.equal(existsSync(join(dir, 'src/feature/partial.txt')), true);

    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'resumed');
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.deepEqual(out.candidate, { head: out.outcome?.candidate?.head, preserved: true, invalidated: false });
    assert.deepEqual(out.outcome?.candidate?.changedPaths, ['src/feature/done.txt']);
    assert.equal(r.calls.maker.length, 1);

    assert.equal(git(p.repo.root, 'for-each-ref', '--format=%(refname)', 'refs/arcfactory/run-1/'), 'refs/arcfactory/run-1/partial-1');
    assert.equal(git(p.repo.root, 'show', 'refs/arcfactory/run-1/partial-1:src/feature/partial.txt'), 'half-written');
    assert.equal(existsSync(join(dir, 'src/feature/partial.txt')), false);
    assert.equal(worktreesFor(p, 1).length, 1);
    assert.equal(eventsOf(p).filter((e) => e.type === 'role.invoked' && e.data['role'] === 'maker').length, 2);
    assert.equal(eventsOf(p).filter((e) => e.type === 'candidate.captured').length, 1);
    assert.equal(statusOf(p).ready.claim, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});

test('a worktree changed after the candidate was captured invalidates it: receipts go stale, the work is preserved, and a new candidate is checked from scratch', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'check.receipt:unit' });
    const oldHead = eventsOf(p).find((e) => e.type === 'candidate.captured')?.data['head'];
    writeIn(workspaceDirFor(p.stateDir, 'run-1', 1), 'src/feature/extra.txt', 'late edit\n');
    assert.equal(statusOf(p).checks[0]?.state, 'pass');

    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'resumed');
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.notEqual(out.outcome?.candidate?.head, oldHead);
    assert.deepEqual(out.candidate, { head: out.outcome?.candidate?.head, preserved: true, invalidated: true });
    assert.deepEqual(out.outcome?.candidate?.changedPaths, ['src/feature/done.txt', 'src/feature/extra.txt']);
    assert.equal(r.calls.maker.length, 0);
    assert.equal(r.calls.checker.length, 1);

    const events = eventsOf(p);
    const invalidated = events.find((e) => e.type === 'candidate.invalidated');
    assert.equal(invalidated?.data['head'], oldHead);
    assert.equal(invalidated?.data['reason'], 'worktree_changed_since_capture');
    assert.equal(git(p.repo.root, 'for-each-ref', '--format=%(refname)', 'refs/arcfactory/run-1/'), 'refs/arcfactory/run-1/partial-1');
    assert.equal(git(p.repo.root, 'show', 'refs/arcfactory/run-1/partial-1:src/feature/extra.txt'), 'late edit');
    // the old head's receipts count for nothing: both checks ran again on the new head
    const onNew = events.filter((e) => e.type === 'check.receipt' && e.data['candidateHead'] === out.outcome?.candidate?.head);
    assert.deepEqual(onNew.map((e) => e.data['checkId']), ['unit', 'lint']);
    const s = statusOf(p);
    assert.equal(s.ready.claim, 'ready_for_owner_review');
    assert.deepEqual(s.candidate.supersededHeads, [oldHead]);
    assert.equal(worktreesFor(p, 1).length, 1);
  } finally { p.cleanup(); }
});

test('changed work outside the slice scope is never turned into a green candidate: the run ends blocked', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'check.receipt:unit' });
    writeIn(workspaceDirFor(p.stateDir, 'run-1', 1), 'README.md', 'smuggled\n');
    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'resumed');
    assert.equal(out.outcome?.label, 'blocked');
    assert.match(out.outcome?.reasons.join('\n') ?? '', /outside the slice scope: README\.md/);
    assert.equal(r.calls.checker.length, 0);
    assert.notEqual(statusOf(p).ready.claim, 'ready_for_owner_review');
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});
