import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resumeRun } from '../../src/recovery/index.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { briefOf } from '../controller/harness.ts';
import { workspaceDirFor } from '../../src/controller/index.ts';
import { coherence, crashChild, eventsOf, finishingRunner, makeRecoveryProject, statusOf, worktreesFor } from './faults.ts';

test('killed while starting the repair attempt: attempt numbering continues, the repair findings reach the maker, the old worktree is dropped once', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'workspace.intended', crashNth: 2, badFirst: true });
    const firstHead = eventsOf(p).find((e) => e.type === 'candidate.captured')?.data['head'];
    assert.equal(worktreesFor(p, 1).length, 1);
    assert.equal(worktreesFor(p, 2).length, 0);

    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'resumed');
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.equal(out.outcome?.attempts, 2);
    assert.equal(r.calls.maker.length, 1);
    const brief = briefOf(r.calls.maker[0]!);
    assert.equal(brief['repair'].previousAttempt, 1);
    assert.equal(brief['repair'].previousHead, firstHead);
    assert.equal(brief['repair'].findings[0].id, 'check-unit');
    assert.equal(brief['repair'].previousReceipts[0].checkId, 'unit');
    assert.equal(brief['repair'].previousReceipts[0].state, 'fail');

    const makerAttempts = eventsOf(p).filter((e) => e.type === 'role.invoked' && e.data['role'] === 'maker').map((e) => e.attempt);
    assert.deepEqual(makerAttempts, [1, 2]);
    assert.equal(worktreesFor(p, 1).length, 0);
    assert.equal(worktreesFor(p, 2).length, 1);
    const c = coherence(p);
    assert.equal(c.heads.length, 2);
    assert.equal(new Set(c.confirmedKeys).size, c.confirmedKeys.length);
    assert.equal(c.seqGapFree, true);
    assert.equal(statusOf(p).ready.claim, 'ready_for_owner_review');
    assert.deepEqual(statusOf(p).candidate.supersededHeads, [firstHead]);
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

test('killed while dropping the superseded worktree: the removal is finished once, confirmed from reality, and the new candidate carries on', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'workspace.removing', badFirst: true });
    assert.equal(worktreesFor(p, 1).length, 1);
    assert.deepEqual(statusOf(p).blocked.map((b) => b.what), ['workspace.remove on ' + workspaceDirFor(p.stateDir, 'run-1', 1)]);

    const r = finishingRunner();
    const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
    assert.equal(out.state, 'resumed');
    assert.deepEqual(out.reconciled.map((e) => [e.idempotencyKey, e.kind, e.action]), [['run-1:1:workspace.remove', 'workspace.remove', 'retry_safe']]);
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.equal(r.calls.maker.length, 0);
    assert.equal(worktreesFor(p, 1).length, 0);
    assert.equal(worktreesFor(p, 2).length, 1);
    const confirmed = eventsOf(p).filter((e) => e.type === 'effect.confirmed' && e.idempotencyKey === 'run-1:1:workspace.remove');
    assert.equal(confirmed.length, 1);
    assert.equal(statusOf(p).blocked.length, 0);
  } finally { p.cleanup(); }
});
