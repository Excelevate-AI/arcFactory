import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { basePolicy, checkerPasses, GOOD_FILES, git, makeProject, makerWrites, nodeCheck, resultFor, roles, UNIT_SCRIPT } from './harness.ts';

test('cancelling while the checker runs preserves the candidate, records run.cancelled and frees the lock (AF-024)', async () => {
  const ac = new AbortController();
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => { ac.abort(); return checkerPasses()(inv); } });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps({ signal: ac.signal }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'cancelled');
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.equal(out.readiness.state, 'not_ready');
    assert.equal(out.checkerResult, null);
    const wsDir = join(p.stateDir, 'workspaces', 'run-1-1');
    assert.equal(out.candidate?.head, git(wsDir, 'rev-parse', 'HEAD'));
    assert.deepEqual(out.cancellation, { mightStillBeRunning: [], workspace: wsDir });
    const events = p.store.readRun('run-1');
    assert.ok(events.ok);
    const cancelled = events.value.find((e) => e.type === 'run.cancelled');
    assert.equal(cancelled?.data['candidateHead'], out.candidate?.head);
    assert.equal(cancelled?.data['workspace'], wsDir);
    assert.equal(events.value.at(-1)?.type, 'run.finished');
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

test('a hung maker does not hang cancellation: the run returns and names what might still be running', async () => {
  const ac = new AbortController();
  const r = roles({ maker: () => { setTimeout(() => ac.abort(), 20); return new Promise(() => {}); } });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps({ signal: ac.signal }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'cancelled');
    assert.equal(out.candidate, null);
    assert.deepEqual(out.cancellation?.mightStillBeRunning, ['maker role invocation t-invocation-1 (the runner cannot be stopped from here)']);
    assert.equal(out.cancellation?.workspace, join(p.stateDir, 'workspaces', 'run-1-1'));
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

test('a maker that finishes after cancellation still leaves its partial candidate preserved', async () => {
  const ac = new AbortController();
  const r = roles({ maker: (inv) => { ac.abort(); return makerWrites(GOOD_FILES)(inv); }, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps({ signal: ac.signal }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'cancelled');
    assert.deepEqual(out.candidate?.changedPaths, ['src/feature/done.txt']);
    assert.deepEqual(out.receipts, []);
    assert.equal(r.calls.checker.length, 0);
  } finally { p.cleanup(); }
});

test('cancelling during a check returns promptly and says the check process may still be running', async () => {
  const ac = new AbortController();
  const policy = basePolicy({ checks: [nodeCheck('unit', 'setTimeout(() => {}, 1500)', { timeoutMs: 5000 })] });
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy });
  setTimeout(() => ac.abort(), 300);
  try {
    const started = Date.now();
    const out = await runSlice(p.deps({ signal: ac.signal }), { sliceId: 'S1', runId: 'run-1' });
    assert.ok(Date.now() - started < 1400);
    assert.equal(out.stopReason, 'cancelled');
    assert.deepEqual(out.cancellation?.mightStillBeRunning, ['check unit (its process stops at its 5000ms timeout at the latest)']);
    assert.notEqual(out.candidate, null);
    assert.equal(r.calls.checker.length, 0);
  } finally { p.cleanup(); }
});

test('a signal that is already aborted starts nothing', async () => {
  const ac = new AbortController();
  ac.abort();
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps({ signal: ac.signal }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'cancelled');
    assert.equal(r.calls.maker.length, 0);
    assert.equal(out.candidate, null);
  } finally { p.cleanup(); }
});
