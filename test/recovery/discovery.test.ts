import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectRun, resumeRun } from '../../src/recovery/index.ts';
import { runSlice } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from '../controller/harness.ts';

test('an empty run log has nothing to resume and says what to do instead', async () => {
  const p = makeProject();
  try {
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'nothing_to_resume');
    assert.equal(out.runId, '');
    assert.deepEqual(out.reconciled, []);
    assert.deepEqual(out.blockers, []);
    assert.equal(out.candidate, null);
    assert.equal(out.safeNextAction, 'No unfinished run exists. Start a slice with "arcfactory run <slice-id>".');
    const events = p.store.read();
    assert.ok(events.ok);
    assert.deepEqual(events.value, []);
  } finally { p.cleanup(); }
});

test('a finished run is reported as already finished and nothing is written', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const before = p.store.read();
    assert.ok(before.ok);
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'already_finished');
    assert.equal(out.runId, 'run-1');
    assert.equal(out.safeNextAction, 'Run run-1 already finished. Review its candidate, or start the next slice with "arcfactory run <slice-id>".');
    const after = p.store.read();
    assert.ok(after.ok);
    assert.equal(after.value.length, before.value.length);
  } finally { p.cleanup(); }
});

function openRun(p: ReturnType<typeof makeProject>, runId: string, finish: boolean): void {
  p.store.append({ type: 'run.started', runId, sliceId: 'S1', data: {} });
  if (finish) p.store.append({ type: 'run.finished', runId, sliceId: 'S1', data: { label: 'blocked', stopReason: 'blocked' } });
}

test('inspect finds the latest unfinished run, or the one named, and writes nothing', async () => {
  const p = makeProject();
  try {
    openRun(p, 'run-a', false);
    openRun(p, 'run-b', false);
    openRun(p, 'run-c', true);
    const before = p.store.read();
    assert.ok(before.ok);
    assert.deepEqual([(await inspectRun(p.deps())).state, (await inspectRun(p.deps())).runId], ['resumable', 'run-b']);
    assert.equal((await inspectRun(p.deps(), { runId: 'run-a' })).runId, 'run-a');
    assert.equal((await inspectRun(p.deps(), { runId: 'run-c' })).state, 'already_finished');
    assert.equal((await inspectRun(p.deps(), { runId: 'run-zzz' })).state, 'nothing_to_resume');
    const after = p.store.read();
    assert.ok(after.ok);
    assert.equal(after.value.length, before.value.length);
  } finally { p.cleanup(); }
});
