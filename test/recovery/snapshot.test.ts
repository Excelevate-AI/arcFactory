// D1: the pristine export of a candidate head is an effect. A crash while it exists leaves a pending effect and a leftover directory;
// resume discards it, re-exports the head if it still needs it, and finishes with no export left behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resumeRun } from '../../src/recovery/index.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { pristineDirFor } from '../../src/controller/pristine.ts';
import { git } from '../controller/harness.ts';
import { crashChild, eventsOf, finishingRunner, makeRecoveryProject } from './faults.ts';
import { RUN_ID } from './fixtures.ts';

for (const crashAt of ['snapshot.intended', 'snapshot.created', 'snapshot.removing']) {
  test(`killed at ${crashAt}: resume discards any leftover export, runs the checks on a fresh one, ends ready and leaves nothing behind`, async () => {
    const p = makeRecoveryProject();
    try {
      crashChild(p, { crashAt });
      const left = pristineDirFor(p.stateDir, RUN_ID, 1);
      const r = finishingRunner();
      const out = await resumeRun(p.deps({ runner: r.runner, ids: makeIdSource('r') }));
      assert.equal(out.state, 'resumed');
      assert.equal(out.outcome?.label, 'ready_for_owner_review');
      assert.ok(out.reconciled.some((e) => e.kind.startsWith('snapshot.')), JSON.stringify(out.reconciled));
      assert.equal(existsSync(left), false, 'the pristine export is removed at the end');
      assert.doesNotMatch(git(p.repo.root, 'worktree', 'list'), /-head\b/);
      const heads = new Set(eventsOf(p).filter((e) => e.type === 'candidate.captured').map((e) => e.data['head']));
      assert.equal(heads.size, 1);
      for (const rc of out.outcome!.receipts) assert.equal(rc.materializedHead, rc.candidateHead);
    } finally { p.cleanup(); }
  });
}
