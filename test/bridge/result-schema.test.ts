import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBridgeResult, validateInvocation } from '../../src/bridge/index.ts';
import type { Invocation } from '../../src/bridge/index.ts';
import { invocation, resultFor, HEAD } from './fixtures.ts';

function inv(over: Record<string, unknown> = {}): Invocation {
  const r = validateInvocation(invocation(over));
  if (!r.ok) throw new Error(r.errors.join(';'));
  return r.value;
}

function errorsOf(x: unknown): string[] {
  const r = validateBridgeResult(x);
  assert.equal(r.ok, false);
  return r.ok ? [] : r.errors;
}

test('a maker result with candidateHead is accepted', () => {
  const r = validateBridgeResult(resultFor(inv()));
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.value.candidateHead, HEAD);
  assert.equal(r.ok && r.value.artifacts[0]?.kind, 'diff');
});

test('a checker result with findings is accepted and findings are shape-checked', () => {
  const checker = inv({ role: 'checker', stage: 'review' });
  const finding = { id: 'F1', severity: 'blocker', summary: 's', assertion: 'a', reproduction: 'r' };
  assert.equal(validateBridgeResult(resultFor(checker, { status: 'fail', findings: [finding] })).ok, true);
  const errs = errorsOf(resultFor(checker, { status: 'fail', findings: [{ id: 'F1', severity: 'catastrophic' }] }));
  assert.ok(errs.some((e) => e.includes('findings[0].severity')));
  assert.ok(errs.some((e) => e.includes('findings[0].summary')));
});

test('rejects non-objects, prose, unknown schemaVersion', () => {
  for (const bad of [null, 'All done! I changed 3 files.', 7, []]) assert.equal(validateBridgeResult(bad).ok, false);
  assert.ok(errorsOf(resultFor(inv(), { schemaVersion: 2 })).some((e) => e.includes('schemaVersion')));
});

test('reports every problem at once, including extra fields', () => {
  const bad = resultFor(inv(), { status: 'great', artifacts: [{ kind: 'diff' }], simulated: true });
  delete bad['contextId'];
  const errs = errorsOf(bad);
  assert.ok(errs.some((e) => e.includes('status')));
  assert.ok(errs.some((e) => e.includes('artifacts[0].path')));
  assert.ok(errs.some((e) => e.includes('artifacts[0].digest')));
  assert.ok(errs.some((e) => e.includes('contextId')));
  assert.ok(errs.some((e) => e.includes('simulated')));
});

test('a maker result without candidateHead is rejected unless it is blocked', () => {
  const noHead = resultFor(inv());
  delete noHead['candidateHead'];
  assert.ok(errorsOf(noHead).some((e) => e.includes('candidateHead')));
  assert.equal(validateBridgeResult({ ...noHead, status: 'blocked', blockedReason: 'no tools' }).ok, true);
});

test('candidateHead must be a 40-hex sha and only a maker may carry one', () => {
  assert.ok(errorsOf(resultFor(inv(), { candidateHead: 'HEAD' })).some((e) => e.includes('candidateHead')));
  const planner = inv({ role: 'planner', stage: 'define' });
  assert.ok(errorsOf(resultFor(planner, { candidateHead: HEAD })).some((e) => e.includes('candidateHead')));
});

test('status blocked requires a blockedReason; findings only from checkers', () => {
  const planner = inv({ role: 'planner', stage: 'define' });
  assert.ok(errorsOf(resultFor(planner, { status: 'blocked' })).some((e) => e.includes('blockedReason')));
  assert.equal(validateBridgeResult(resultFor(planner, { status: 'blocked', blockedReason: 'brief missing' })).ok, true);
  assert.ok(errorsOf(resultFor(planner, { findings: [] })).some((e) => e.includes('findings')));
});

test('a planner result may carry a route validated against Job and Size', () => {
  const planner = inv({ role: 'planner', stage: 'discover' });
  const r = validateBridgeResult(resultFor(planner, { route: { job: 'fix', size: 'feature' } }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.value.route, { job: 'fix', size: 'feature' });
  assert.equal(validateBridgeResult(resultFor(planner)).ok, true);
});

test('a planner route with an unknown job or size, a missing half, or extra keys is rejected', () => {
  const planner = inv({ role: 'planner', stage: 'discover' });
  assert.ok(errorsOf(resultFor(planner, { route: { job: 'dance', size: 'feature' } })).some((e) => e.includes('route.job')));
  assert.ok(errorsOf(resultFor(planner, { route: { job: 'build', size: 'huge' } })).some((e) => e.includes('route.size')));
  assert.ok(errorsOf(resultFor(planner, { route: { job: 'build' } })).some((e) => e.includes('route.size: required')));
  assert.ok(errorsOf(resultFor(planner, { route: { job: 'build', size: 'spike', why: 'x' } })).some((e) => e.includes('route.why: unknown field')));
  assert.ok(errorsOf(resultFor(planner, { route: 'build/feature' })).some((e) => e.includes('route')));
});

test('only a planner result may carry a route', () => {
  for (const role of ['maker', 'checker', 'explorer'] as const) {
    const errs = errorsOf(resultFor(inv({ role }), { route: { job: 'build', size: 'spike' } }));
    assert.ok(errs.some((e) => e.includes('route: only a planner result may carry one')), role);
  }
});

// N7: `reviewEvidence` is an optional, additive checker-only field (ADR-002: compatible extension, schemaVersion stays 1).
test('a checker result may carry reviewEvidence; a result without it is still valid (compatible extension, schemaVersion 1)', () => {
  const checker = inv({ role: 'checker', stage: 'review' });
  const entry = { path: 'test/a.test.ts', disposition: 'finding', excerpt: ['it.skip("x")'], note: 'skips the test' };
  const withEvidence = validateBridgeResult(resultFor(checker, { reviewEvidence: [entry, { path: 'ci.yml', disposition: 'no_issue', excerpt: ['a', 'b'] }] }));
  assert.equal(withEvidence.ok, true);
  assert.equal(withEvidence.ok && withEvidence.value.schemaVersion, 1);
  assert.equal(withEvidence.ok && withEvidence.value.reviewEvidence?.[0]?.path, 'test/a.test.ts');
  assert.equal(validateBridgeResult(resultFor(checker)).ok, true);
});

test('reviewEvidence is shape-checked: disposition, a non-empty path, an excerpt of strings, no unknown keys, bounded size', () => {
  const checker = inv({ role: 'checker', stage: 'review' });
  const ok = { path: 'p', disposition: 'no_issue', excerpt: ['x'] };
  const bad: Array<[string, unknown, string]> = [
    ['disposition', { ...ok, disposition: 'looks fine' }, 'reviewEvidence[0].disposition'],
    ['path', { ...ok, path: '' }, 'reviewEvidence[0].path'],
    ['excerpt type', { ...ok, excerpt: 'x' }, 'reviewEvidence[0].excerpt'],
    ['excerpt element', { ...ok, excerpt: [1] }, 'reviewEvidence[0].excerpt'],
    ['empty excerpt', { ...ok, excerpt: [] }, 'reviewEvidence[0].excerpt'],
    ['unknown key', { ...ok, verdict: 'pass' }, 'reviewEvidence[0].verdict: unknown field'],
    ['not an object', 'text', 'reviewEvidence[0]'],
    ['too many lines', { ...ok, excerpt: Array.from({ length: 201 }, () => 'x') }, 'reviewEvidence[0].excerpt'],
    ['line too long', { ...ok, excerpt: ['x'.repeat(4001)] }, 'reviewEvidence[0].excerpt'],
  ];
  for (const [name, entry, expected] of bad) {
    assert.ok(errorsOf(resultFor(checker, { reviewEvidence: [entry] })).some((e) => e.includes(expected)), name);
  }
  assert.ok(errorsOf(resultFor(checker, { reviewEvidence: 'none' })).some((e) => e.includes('reviewEvidence: must be an array')));
  assert.ok(errorsOf(resultFor(checker, { reviewEvidence: Array.from({ length: 1001 }, () => ok) })).some((e) => e.includes('reviewEvidence')));
});

test('only a checker result may carry reviewEvidence', () => {
  const entry = { path: 'p', disposition: 'no_issue', excerpt: ['x'] };
  for (const role of ['maker', 'planner', 'explorer'] as const) {
    const r = inv({ role, stage: role === 'maker' ? 'build' : 'discover' });
    assert.ok(errorsOf(resultFor(r, { reviewEvidence: [entry] })).some((e) => e.includes('reviewEvidence')), role);
  }
});
