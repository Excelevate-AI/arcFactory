import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectRun } from '../../src/recovery/index.ts';
import { git } from '../controller/harness.ts';
import { crashChild, makeRecoveryProject } from './faults.ts';

test('inspect reports what resume would do from real state, and leaves the log (torn tail included), lock, worktree and refs exactly as found', async () => {
  const p = makeRecoveryProject();
  try {
    crashChild(p, { crashAt: 'workspace.created', tornLog: true });
    const snapshot = () => ({
      log: readFileSync(join(p.stateDir, 'events.jsonl'), 'utf8'),
      lock: readFileSync(join(p.stateDir, 'writer.lock'), 'utf8'),
      worktrees: git(p.repo.root, 'worktree', 'list', '--porcelain'),
      refs: git(p.repo.root, 'for-each-ref'),
    });
    const before = snapshot();
    assert.equal(before.log.endsWith('"type":"no'), true);

    const report = await inspectRun(p.deps({ store: undefined }));
    assert.equal(report.state, 'resumable');
    assert.equal(report.runId, 'run-1');
    assert.deepEqual(report.reconciled.map((e) => [e.idempotencyKey, e.action]), [['run-1:1:workspace', 'confirmed']]);
    assert.deepEqual(report.blockers, []);
    assert.equal(report.safeNextAction, 'Run "arcfactory resume" to continue run-1 (the writer lock of the dead process will be taken over).');
    assert.deepEqual(snapshot(), before);
    assert.equal(existsSync(join(p.stateDir, 'writer.lock')), true);
  } finally { p.cleanup(); }
});
