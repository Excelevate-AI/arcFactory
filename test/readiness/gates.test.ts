import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReadiness, REASONS } from '../../src/readiness/index.ts';
import { greenInput, map, checkerPass, HEAD, OLD_HEAD } from './fixtures.ts';
import type { CheckerResult } from '../../src/domain/types.ts';

const approval = (planRevision: number) => ({ approvalId: 'ap-1', approver: 'richard', planRevision, at: '2026-01-01T00:00:00.000Z' });
const product = { ...map, size: 'product' as const };

test('a Product plan with the current revision approved can be ready', () => {
  const r = evaluateReadiness(greenInput({ map: { ...product, approval: approval(3) } }));
  assert.equal(r.state, 'ready_for_owner_review');
});

test('an unapproved Product plan is not ready', () => {
  const r = evaluateReadiness(greenInput({ map: product }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Product plan revision 3 has no owner approval.']);
});

test('NFR-03 plan approved at an older revision is not ready', () => {
  const r = evaluateReadiness(greenInput({ map: { ...product, approval: approval(2) } }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Product plan approval is for revision 2, not current revision 3.']);
});

test('N12: when the caller says whether a signed approval matches, that alone decides the Product plan check', () => {
  // A hand-written block (even for the current revision) is not an approval when the signed record does not match.
  const handWritten = evaluateReadiness(greenInput({ map: { ...product, approval: approval(3) }, planApproved: false }));
  assert.equal(handWritten.state, 'not_ready');
  assert.deepEqual(handWritten.reasons, ['Product plan revision 3 has no owner approval.']);
  // And a matching signed record does not need the block to be present.
  assert.equal(evaluateReadiness(greenInput({ map: product, planApproved: true })).state, 'ready_for_owner_review');
});

test('a Feature plan needs no plan approval', () => {
  const r = evaluateReadiness(greenInput({ map: { ...map, size: 'feature', approval: null } }));
  assert.equal(r.state, 'ready_for_owner_review');
});

test('NFR-03 absent checker result: green checks alone are never ready', () => {
  const r = evaluateReadiness(greenInput({ checkerResult: null }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['No checker result exists for this candidate.']);
});

test('NFR-03 malformed checker result is not ready', () => {
  for (const bad of [
    {}, { candidateHead: HEAD, contextId: 'c', verdict: 'maybe', findings: [] },
    { candidateHead: HEAD, contextId: 'c', verdict: 'pass' },
    { candidateHead: HEAD, contextId: '', verdict: 'pass', findings: [] },
    { candidateHead: HEAD, contextId: 'c', verdict: 'pass', findings: [null] },
    'pass',
  ]) {
    const r = evaluateReadiness(greenInput({ checkerResult: bad as unknown as CheckerResult }));
    assert.equal(r.state, 'not_ready', JSON.stringify(bad));
    assert.deepEqual(r.reasons, ['Checker result is malformed and cannot be trusted.'], JSON.stringify(bad));
  }
});

test('NFR-03 checker reviewed a different candidate: not ready', () => {
  const r = evaluateReadiness(greenInput({ checkerResult: checkerPass({ candidateHead: OLD_HEAD }) }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Checker result is for a different candidate head than the current candidate.']);
});

test('NFR-03 maker-context reuse: a checker whose context was the maker\'s does not meet the gate', () => {
  const r = evaluateReadiness(greenInput({
    checkerResult: checkerPass({ contextId: 'maker-ctx-1' }), makerContextIds: ['maker-ctx-0', 'maker-ctx-1'],
  }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Checker context was also used by the maker, so the review is not independent.']);
});

test('a checker verdict of fail is not ready', () => {
  const r = evaluateReadiness(greenInput({ checkerResult: checkerPass({ verdict: 'fail' }) }));
  assert.deepEqual(r.reasons, ['Checker verdict is fail.']);
});

test('a checker verdict of blocked is not ready', () => {
  const r = evaluateReadiness(greenInput({ checkerResult: checkerPass({ verdict: 'blocked', blockedReason: 'x' }) }));
  assert.deepEqual(r.reasons, ['Checker verdict is blocked.']);
});

test('a checker pass that still lists a blocker or major finding is not ready; minor is fine', () => {
  const finding = (severity: 'blocker' | 'major' | 'minor') =>
    ({ id: 'F1', severity, summary: 's', assertion: 'a', reproduction: 'r' });
  for (const sev of ['blocker', 'major'] as const) {
    const r = evaluateReadiness(greenInput({ checkerResult: checkerPass({ findings: [finding(sev)] }) }));
    assert.deepEqual(r.reasons, ['Checker result lists 1 blocker/major finding(s).'], sev);
  }
  const r = evaluateReadiness(greenInput({ checkerResult: checkerPass({ findings: [finding('minor')] }) }));
  assert.equal(r.state, 'ready_for_owner_review');
});

test('NFR-03 weakened tests flagged without review: not ready', () => {
  const r = evaluateReadiness(greenInput({ guardFlagged: true, guardReviewed: false }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, [REASONS.GUARD_UNREVIEWED]);
});

test('flagged guard changes that were independently reviewed on this candidate can be ready', () => {
  const r = evaluateReadiness(greenInput({ guardFlagged: true, guardReviewed: true }));
  assert.equal(r.state, 'ready_for_owner_review');
});

test('flagged and reviewed but the checker looked at an older candidate: still not ready', () => {
  const r = evaluateReadiness(greenInput({
    guardFlagged: true, guardReviewed: true, checkerResult: checkerPass({ candidateHead: OLD_HEAD }),
  }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Checker result is for a different candidate head than the current candidate.']);
});

test('NFR-03 scope violation: not ready and names the paths', () => {
  const r = evaluateReadiness(greenInput({ scopeViolations: ['docs/secret.md', 'ci/deploy.yml'] }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Candidate changed paths outside the slice scope: docs/secret.md, ci/deploy.yml.']);
});

test('NFR-03 open gate: not ready, one reason per gate', () => {
  const r = evaluateReadiness(greenInput({ openGates: ['approve_plan', 'owner_data_permission'] }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Policy gate is open: approve_plan.', 'Policy gate is open: owner_data_permission.']);
});

test('several failures are all reported, each once, in a stable order', () => {
  const r = evaluateReadiness(greenInput({
    scopeViolations: ['x'], openGates: ['g'], checkerResult: null, receipts: [],
  }));
  assert.deepEqual(r.reasons, [
    'Required check "unit" is planned on the current candidate.',
    'Required check "lint" is planned on the current candidate.',
    'Acceptance "AC-1" is not proven (planned).',
    'Acceptance "AC-2" is not proven (planned).',
    'No checker result exists for this candidate.',
    'Candidate changed paths outside the slice scope: x.',
    'Policy gate is open: g.',
  ]);
});

test('N7: an unaccepted guard review lists the precise problems after the general reason; an accepted one lists none', () => {
  const bad = evaluateReadiness(greenInput({ guardFlagged: true, guardReviewed: false, guardReviewProblems: ['test/a.test.ts: no review evidence'] }));
  assert.deepEqual(bad.reasons, [REASONS.GUARD_UNREVIEWED, 'Guard review: test/a.test.ts: no review evidence']);
  const good = evaluateReadiness(greenInput({ guardFlagged: true, guardReviewed: true, guardReviewProblems: ['ignored when reviewed'] }));
  assert.equal(good.state, 'ready_for_owner_review');
  assert.match(REASONS.GUARD_UNREVIEWED, /acknowledgement/);
  assert.match(REASONS.GUARD_UNREVIEWED, /advisory/);
  assert.doesNotMatch(REASONS.GUARD_UNREVIEWED, /independently reviewed/);
});
