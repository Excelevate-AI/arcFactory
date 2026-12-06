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
