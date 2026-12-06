import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { resumeRun } from '../../src/recovery/index.ts';
import { checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from '../controller/harness.ts';

test('a run that died right after run.started is continued under the same run id and reaches ready', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: { mode: 'guided' } });
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'resumed');
    assert.equal(out.runId, 'run-1');
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.equal(out.outcome?.runId, 'run-1');
    const types = p.types('run-1');
    assert.equal(types.filter((t) => t === 'run.started').length, 1);
    assert.equal(types.filter((t) => t === 'run.finished').length, 1);
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '']);
  assert.ok(typeof r.pid === 'number' && r.pid > 0);
  return r.pid;
}

test('a stale writer lock left by a dead process is taken over and the takeover is recorded', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: {} });
    assert.ok(p.store.acquireWriterLock({ runId: 'run-1', owner: 'controller', pid: deadPid() }).ok);
    assert.equal(p.store.inspectWriterLock().state, 'stale');
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'resumed');
    const events = p.store.read();
    assert.ok(events.ok);
    const takeover = events.value.find((e) => e.type === 'lock.acquired' && e.data['takeover'] === true);
    assert.equal(takeover?.data['owner'], 'recovery');
    assert.equal((takeover?.data['previous'] as { runId: string }).runId, 'run-1');
    const note = events.value.find((e) => e.type === 'note' && e.data['kind'] === 'stale_lock_taken_over');
    assert.equal(note?.runId, 'run-1');
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

test('a live writer blocks resume, names the holder, and nothing is written or run', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: {} });
    const held = p.store.acquireWriterLock({ runId: 'run-1', owner: 'alice' });
    assert.ok(held.ok);
    const before = p.store.read();
    assert.ok(before.ok);
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'blocked');
    assert.equal(out.blockers.length, 1);
    assert.equal(out.blockers[0]?.kind, 'writer_lock');
    assert.match(out.blockers[0]?.what ?? '', /owner "alice"/);
    assert.match(out.safeNextAction, /alice/);
    assert.equal(out.outcome, undefined);
    assert.equal(r.calls.maker.length, 0);
    const after = p.store.read();
    assert.ok(after.ok);
    assert.equal(after.value.length, before.value.length);
    held.value.release();
  } finally { p.cleanup(); }
});
