import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus } from '../../src/status/index.ts';
import type { StatusInput } from '../../src/status/index.ts';
import { BASE, HEAD_A, HEAD_B, NOW, approving, lintCheck, log, map, policy, receiptData, unitCheck } from './fixtures.ts';

type L = ReturnType<typeof log>;
const base = (): L => {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  return l;
};
const withCandidate = (): L => {
  const l = base();
  l.push('candidate.captured', { base: BASE, head: HEAD_A }, { sliceId: 'S2', attempt: 1 });
  return l;
};
const rec = (l: L, def: typeof unitCheck, state: 'pass' | 'fail' | 'blocked', min: number, over: object = {}) =>
  l.push('check.receipt', receiptData(def, HEAD_A, state, `2026-12-06T10:${String(min).padStart(2, '0')}:00.000Z`, over), { sliceId: 'S2' });
const nextOf = (l: L, over: Partial<StatusInput> = {}) => {
  const m = projectStatus({ map, policy, events: l.events, now: NOW, ...over });
  return { owner: m.next.owner, action: m.next.action, source: m.next.source };
};

test('no slice admitted: the next dependency-ready slice is started by its owner', () => {
  assert.deepEqual(nextOf(log()), { owner: 'richard', action: 'Start slice S1 with "arcfactory run S1".', source: 'docs/arcfactory/map.json' });
});

test('an unapproved Product plan: approve it first, nothing else is safe', () => {
  assert.deepEqual(nextOf(log(), { map: { ...map, approval: null }, events: approving(log().events, null) }), {
    owner: 'richard',
    action: 'Review plan revision 2 and approve it with "arcfactory plan approve --as <Name>" (plan revision 2 has no signed approval); no maker runs until a signed approval exists.',
    source: 'docs/arcfactory/map.json',
  });
  // N12: the block in the file alone is not an approval either, and the status says so.
  const handWritten = nextOf(log(), { events: approving(log().events, null) });
  assert.match(handWritten.action, /^Review plan revision 2 and approve it with "arcfactory plan approve --as <Name>" \(map\.json carries an approval block .* display only/);
});

test('a waiting decision outranks check work', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'fail', 10);
  l.push('decision.queued', { id: 'd-1', question: 'Ship the tenant header?', owner: 'maria' });
  assert.deepEqual(nextOf(l), { owner: 'maria', action: 'Answer "Ship the tenant header?"', source: 'event 4' });
});

test('a resolved decision no longer waits', () => {
  const l = base();
  l.push('decision.queued', { id: 'd-1', question: 'Ship?' });
  l.push('approval.waiting', { id: 'a-1', action: 'export_packet', target: 'docs/proof' });
  l.push('approval.refused', { id: 'a-1' });
  l.push('note', { resolves: 'd-1' });
  assert.deepEqual(projectStatus({ map, policy, events: l.events, now: NOW }).waiting, []);
});

test('no candidate yet: the controller continues the slice', () => {
  assert.deepEqual(nextOf(base()), { owner: 'controller', action: 'Run "arcfactory resume" to continue slice S2.', source: 'event 1' });
});

test('planned checks are run by the controller', () => {
  assert.equal(nextOf(withCandidate()).action, 'Run "arcfactory resume" to run the planned checks: unit, lint.');
});

test('a failed check starts a bounded repair', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'fail', 11);
  assert.deepEqual(nextOf(l), {
    owner: 'controller', action: 'Run "arcfactory resume": a bounded repair starts from failed check lint.', source: 'event 4',
  });
});

test('a blocked check needs its owner to fix the cause before resuming', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'blocked', 11, { cause: 'spawn_error' });
  assert.equal(nextOf(l).owner, 'richard');
  assert.equal(nextOf(l).action, 'Fix blocked check lint (spawn_error), then run "arcfactory resume".');
});

test('stale checks are re-run before anything else about the candidate', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'pass', 11);
  l.push('candidate.captured', { base: BASE, head: HEAD_B }, { sliceId: 'S2', attempt: 2 });
  assert.equal(nextOf(l).action, 'Run "arcfactory resume" to re-run checks on the current candidate.');
  assert.equal(nextOf(l).owner, 'controller');
});

test('all checks pass but no checker result: start the independent checker', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'pass', 11);
  assert.equal(nextOf(l).action, 'Run "arcfactory resume" to start the independent checker.');
});

test('ready for owner review: the owner reviews; arcFactory never merges', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'pass', 11);
  l.push('checker.result', { verdict: 'pass', candidateHead: HEAD_A, contextId: 'c' }, { sliceId: 'S2' });
  assert.deepEqual(nextOf(l, { readiness: { state: 'ready_for_owner_review', reasons: [] } }), {
    owner: 'richard',
    action: 'Review candidate abcdef1 and decide whether to accept it; arcFactory never merges or deploys.',
    source: 'event 2',
  });
});

test('when every slice is ready only the human release decision remains', () => {
  const one = { ...map, slices: [map.slices[1]!].map((x) => ({ ...x, dependsOn: [] })) };
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'pass', 11);
  l.push('checker.result', { verdict: 'pass', candidateHead: HEAD_A, contextId: 'c' }, { sliceId: 'S2' });
  const m = projectStatus({ map: one, policy, events: approving(l.events, one), now: NOW, readiness: { state: 'ready_for_owner_review', reasons: [] } });
  assert.equal(m.next.owner, 'richard');
  assert.equal(m.next.action, 'Every slice is ready for owner review. Merge and deploy remain human actions; arcFactory never performs them.');
});

test('a ready current slice with more slices ahead asks for the owner review, not a release', () => {
  const l = withCandidate();
  rec(l, unitCheck, 'pass', 10);
  rec(l, lintCheck, 'pass', 11);
  l.push('checker.result', { verdict: 'pass', candidateHead: HEAD_A, contextId: 'c' }, { sliceId: 'S2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: { state: 'ready_for_owner_review', reasons: [] } });
  assert.match(m.next.action, /^Review candidate abcdef1/);
});
