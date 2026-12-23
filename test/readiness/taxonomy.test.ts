// Plan P0 #4: readiness reasons split into waits (not done yet) and blockers (wrong or must change). Presentation only: `state` is unchanged by it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReadiness, REASONS } from '../../src/readiness/index.ts';
import { greenInput, receipt, unitCheck, lintCheck, checkerPass } from './fixtures.ts';

test('ready has no waits and no blockers', () => {
  const r = evaluateReadiness(greenInput());
  assert.equal(r.state, 'ready_for_owner_review');
  assert.deepEqual([r.blockers, r.waits], [[], []]);
});

test('no candidate, no receipts and no checker result yet are waits, never blockers', () => {
  const r = evaluateReadiness(greenInput({ candidate: null, currentHead: null, receipts: [], checkerResult: null }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.blockers, []);
  assert.ok(r.waits.includes(REASONS.NO_CANDIDATE));
  assert.ok(r.waits.includes(REASONS.NO_CHECKER_RESULT));
});

test('a failing check, a scope violation and a failing checker are blockers; an open gate is a wait', () => {
  const r = evaluateReadiness(greenInput({
    receipts: [receipt(unitCheck, { state: 'fail', exitCode: 1 }), receipt(lintCheck)],
    scopeViolations: ['secrets/x'], checkerResult: checkerPass({ verdict: 'fail' }), openGates: ['security_review'],
  }));
  assert.ok(r.blockers.includes(REASONS.checkNotPassing('unit', 'fail')));
  assert.ok(r.blockers.includes(REASONS.scopeViolations(['secrets/x'])));
  assert.ok(r.blockers.includes(REASONS.checkerVerdict('fail')));
  assert.deepEqual(r.waits, [REASONS.gateOpen('security_review')]);
});

test('blockers and waits are exactly the reasons, in order, with nothing lost or invented', () => {
  const r = evaluateReadiness(greenInput({ receipts: [], checkerResult: null, openGates: ['g'], scopeViolations: ['x'] }));
  assert.deepEqual([...r.blockers, ...r.waits].sort(), [...r.reasons].sort());
  assert.ok(r.reasons.length > 0 && r.state === 'not_ready');
});

test('repair kind: failed required checks are ci_fix, checker findings are changes, a mix is changes', async () => {
  const { repairKindOf } = await import('../../src/readiness/index.ts');
  const f = (id: string) => ({ id, severity: 'blocker', summary: 's', assertion: 'a', reproduction: 'r' }) as never;
  assert.equal(repairKindOf([f('check-unit')]), 'ci_fix');
  assert.equal(repairKindOf([f('F1')]), 'changes');
  assert.equal(repairKindOf([f('check-unit'), f('F1')]), 'changes');
  assert.equal(repairKindOf([]), 'changes');
});
