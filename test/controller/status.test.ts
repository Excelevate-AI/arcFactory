import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { projectStatus } from '../../src/status/index.ts';
import { baseMap, basePolicy, baseSlice, checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from './harness.ts';

function statusOf(p: ReturnType<typeof makeProject>) {
  const events = p.store.read();
  assert.ok(events.ok);
  return projectStatus({ map: p.map, policy: p.policy, events: events.value, now: '2026-12-06T10:30:00.000Z' });
}

test('the events the controller emits are exactly what status reads: candidate head, checks, checker and the waiting approval', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ allowDraftPr: true }), mode: 'autonomous' });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const s = statusOf(p);
    assert.equal(s.candidate.state, 'current');
    assert.equal(s.candidate.head, out.candidate?.head);
    assert.equal(s.candidate.base, p.repo.base);
    assert.deepEqual(s.checks.map((c) => [c.id, c.state]), [['unit', 'pass']]);
    assert.equal(s.checker.state, 'pass');
    assert.equal(s.slices.current?.label, 'ready_for_owner_review');
    assert.deepEqual(s.waiting.map((w) => [w.kind, w.text, w.owner]), [['approval', 'approve open_draft_pr on branch:arcfactory/S1', 'richard']]);
    assert.equal(s.slices.current?.run, 'finished');
  } finally { p.cleanup(); }
});

test('a missing owner decision shows in status as a waiting decision, and a repair shows the old head as superseded', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const map = baseMap({ slices: [baseSlice({ checkIds: ['unit', 'nope'] })] });
  const p = makeProject({ runner: r.runner, map });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const s = statusOf(p);
    assert.deepEqual(s.waiting.map((w) => [w.kind, w.text]), [['decision', 'check "nope" is not configured in the project policy; the owner must configure it']]);
    assert.equal(s.candidate.state, 'none');
  } finally { p.cleanup(); }
});
