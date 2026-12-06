import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { openRunStore } from '../../src/store/index.ts';
import { baseMap, basePolicy, baseSlice, checkerPasses, makeProject, roles, makerWrites, GOOD_FILES } from './harness.ts';

test('an unapproved Product plan never launches the maker, and the run is still recorded and released', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const p = makeProject({ map: baseMap({ size: 'product', trustBoundaries: ['not_applicable: synthetic'] }), runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'plan_not_approved');
    assert.equal(out.label, 'blocked');
    assert.equal(out.candidate, null);
    assert.equal(r.calls.maker.length, 0);
    assert.equal(out.attempts, 0);
    assert.deepEqual(p.types('run-1').filter((t) => !t.startsWith('lock.')), ['run.started', 'slice.label', 'run.finished']);
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

test('a run is refused while another writer holds the project lock, and calls no maker', async () => {
  const second = roles({ maker: makerWrites(GOOD_FILES) });
  const p = makeProject({ runner: second.runner });
  const other = openRunStore(p.stateDir, p.clock);
  assert.ok(other.ok);
  const held = other.value.acquireWriterLock({ runId: 'run-A', owner: 'other-session' });
  assert.ok(held.ok);
  try {
    const refused = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-B' });
    assert.equal(refused.stopReason, 'blocked');
    assert.equal(refused.label, 'blocked');
    assert.match(refused.reasons.join(' '), /writer lock is held by owner "other-session" \(run run-A/);
    assert.equal(second.calls.maker.length, 0);
    assert.equal(refused.events, 0);
    assert.equal(p.store.inspectWriterLock().state, 'held');
  } finally { held.value.release(); p.cleanup(); }
});

test('a slice naming a check the owner never configured is blocked as scope_unresolved before any maker call', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const map = baseMap({ slices: [baseSlice({ checkIds: ['unit', 'e2e-nope'] })] });
  const p = makeProject({ map, runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'scope_unresolved');
    assert.equal(out.label, 'blocked');
    assert.match(out.reasons.join('\n'), /check "e2e-nope" is not configured in the project policy/);
    assert.equal(r.calls.maker.length, 0);
    assert.equal(out.waiting.length, 1);
    assert.equal(out.waiting[0]?.kind, 'decision');
    assert.equal(out.waiting[0]?.target, 'check "e2e-nope" is not configured in the project policy');
  } finally { p.cleanup(); }
});

test('missing scope or testable outcome stops the build step with the exact missing decision (AF-005)', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const map = baseMap({ slices: [baseSlice({ allowedPaths: ['  '], acceptanceIds: [] })] });
  const p = makeProject({ map, runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'scope_unresolved');
    assert.deepEqual(out.waiting.map((w) => w.target), ['missing: scope', 'missing: testable outcome']);
    assert.equal(r.calls.maker.length, 0);
    assert.ok(p.types('run-1').includes('decision.queued'));
  } finally { p.cleanup(); }
});

test('an unknown slice and unmet dependencies are blocked, not scope problems', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const map = baseMap({ slices: [baseSlice(), baseSlice({ id: 'S2', dependsOn: ['S1'], allowedPaths: ['src/two/'] })] });
  const p = makeProject({ map, runner: r.runner });
  try {
    const dep = await runSlice(p.deps(), { sliceId: 'S2', runId: 'run-1' });
    assert.equal(dep.stopReason, 'blocked');
    assert.match(dep.reasons.join(' '), /unmet dependencies: S1/);
    const unknown = await runSlice(p.deps(), { sliceId: 'S9', runId: 'run-2' });
    assert.equal(unknown.stopReason, 'blocked');
    assert.match(unknown.reasons.join(' '), /unknown slice S9/);
    assert.equal(r.calls.maker.length, 0);
  } finally { p.cleanup(); }
});

test('a slice whose text or paths raise the size above the approved plan is blocked: it needs a new plan revision (AF-006)', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const map = baseMap({ size: 'feature', slices: [baseSlice({ goal: 'Add password login for users' })] });
  const p = makeProject({ map, runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'blocked');
    assert.match(out.reasons.join('\n'), /raises size from feature to product; this needs a new plan revision/);
    assert.match(out.reasons.join('\n'), /authentication: text mentions "password"/);
    assert.equal(r.calls.maker.length, 0);
  } finally { p.cleanup(); }
});

function frozenEvent(p: ReturnType<typeof makeProject>, runId: string) {
  const r = p.store.readRun(runId);
  assert.ok(r.ok);
  return r.value.find((e) => e.type === 'slice.frozen');
}

test('admission freezes brief, base, paths, data, checks and limits into one digest; changing any input changes it (AF-011)', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const p = makeProject({ runner: r.runner });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-2' });
    const first = frozenEvent(p, 'run-1');
    const again = frozenEvent(p, 'run-2');
    assert.deepEqual(p.types('run-1').filter((t) => !t.startsWith('lock.')).slice(0, 4), ['run.started', 'slice.admitted', 'slice.frozen', 'assumption.recorded']);
    assert.equal(first?.data['base'], p.repo.base);
    assert.match(String(first?.data['digest']), /^[0-9a-f]{64}$/);
    assert.equal(first?.data['digest'], again?.data['digest']);
    assert.deepEqual(first?.data['allowedPaths'], ['src/feature/', 'test/feature/']);
    assert.deepEqual(first?.data['limits'], { maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000 });
    p.map.slices[0]!.allowedPaths = ['src/feature/'];
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-3' });
    assert.notEqual(frozenEvent(p, 'run-3')?.data['digest'], first?.data['digest']);
  } finally { p.cleanup(); }
});

test('a frozen input mutated mid-run blocks the slice: it needs a new scope revision (AF-011)', async () => {
  const p = makeProject();
  const r = roles({
    maker: (inv) => { p.map.slices[0]!.allowedPaths.push('src/'); return makerWrites(GOOD_FILES)(inv); },
    checker: checkerPasses(),
  });
  try {
    const out = await runSlice(p.deps({ runner: r.runner }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'blocked');
    assert.equal(out.label, 'blocked');
    assert.match(out.reasons.join('\n'), /the frozen scope of slice S1 changed during the run; this needs a new scope revision/);
    assert.deepEqual(out.receipts, []);
    assert.equal(r.calls.checker.length, 0);
    assert.notEqual(out.candidate, null);
  } finally { p.cleanup(); }
});

test('an exception inside the run still emits run.finished and releases the lock', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ allowDraftPr: true }), mode: 'autonomous' });
  try {
    await assert.rejects(
      runSlice(p.deps({ onDecisionQueued: () => { throw new Error('owner inbox is down'); } }), { sliceId: 'S1', runId: 'run-1' }),
      /owner inbox is down/,
    );
    const events = p.store.readRun('run-1');
    assert.ok(events.ok);
    const finished = events.value.find((e) => e.type === 'run.finished');
    assert.equal(finished?.data['error'], 'Error: owner inbox is down');
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});
