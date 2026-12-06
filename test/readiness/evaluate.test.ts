import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReadiness } from '../../src/readiness/index.ts';
import { greenInput, OLD_HEAD, receipt, unitCheck, lintCheck, checkDef, policy, slice, map } from './fixtures.ts';

test('a candidate with every gate satisfied is ready_for_owner_review', () => {
  const r = evaluateReadiness(greenInput());
  assert.equal(r.state, 'ready_for_owner_review');
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.checkStates, { unit: 'pass', lint: 'pass' });
  assert.deepEqual(r.acceptanceStates, { 'AC-1': 'pass', 'AC-2': 'pass' });
});

test('no candidate yet is not ready and every check is still planned', () => {
  const r = evaluateReadiness(greenInput({ candidate: null, receipts: [], checkerResult: null }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, [
    'No candidate has been captured for this slice.',
    'Required check "unit" is planned on the current candidate.',
    'Required check "lint" is planned on the current candidate.',
    'Acceptance "AC-1" is not proven (planned).',
    'Acceptance "AC-2" is not proven (planned).',
    'No checker result exists for this candidate.',
  ]);
  assert.deepEqual(r.checkStates, { unit: 'planned', lint: 'planned' });
});

// ---- NFR-03 adversarial cases ----

test('NFR-03 wrong candidate: head moved after capture makes everything stale and never ready', () => {
  const r = evaluateReadiness(greenInput({ currentHead: OLD_HEAD }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, [
    'Candidate is stale: its head is not the current head of the workspace.',
    'Required check "unit" is stale on the current candidate.',
    'Required check "lint" is stale on the current candidate.',
    'Acceptance "AC-1" is not proven (stale).',
    'Acceptance "AC-2" is not proven (stale).',
    'Checker result is for a different candidate head than the current candidate.',
  ]);
  assert.deepEqual(r.checkStates, { unit: 'stale', lint: 'stale' });
});

test('an unknown current head cannot confirm the candidate', () => {
  const r = evaluateReadiness(greenInput({ currentHead: null }));
  assert.equal(r.state, 'not_ready');
  assert.equal(r.reasons[0], 'Current head is unknown, so the candidate cannot be confirmed.');
});

test('NFR-03 stale CI/receipt on an older head is stale, not pass', () => {
  const r = evaluateReadiness(greenInput({
    receipts: [receipt(unitCheck, { candidateHead: OLD_HEAD }), receipt(lintCheck)],
  }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Required check "unit" is stale on the current candidate.',
    'Acceptance "AC-1" is not proven (stale).']);
  assert.equal(r.checkStates['unit'], 'stale');
});

test('NFR-03 one blocked check among passes withholds ready and is reported as blocked', () => {
  const r = evaluateReadiness(greenInput({
    receipts: [receipt(unitCheck), receipt(lintCheck, { state: 'blocked', cause: 'spawn_error', exitCode: null })],
  }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Required check "lint" is blocked on the current candidate.',
    'Acceptance "AC-2" is not proven (blocked).']);
  assert.deepEqual(r.checkStates, { unit: 'pass', lint: 'blocked' });
});

test('a failing required check withholds ready', () => {
  const r = evaluateReadiness(greenInput({
    receipts: [receipt(unitCheck, { state: 'fail', cause: 'exit_nonzero', exitCode: 1 }), receipt(lintCheck)],
  }));
  assert.equal(r.state, 'not_ready');
  assert.equal(r.checkStates['unit'], 'fail');
  assert.equal(r.reasons[0], 'Required check "unit" is fail on the current candidate.');
});

test('NFR-03 missing required check receipt is planned, never pass', () => {
  const r = evaluateReadiness(greenInput({ receipts: [receipt(unitCheck)] }));
  assert.equal(r.state, 'not_ready');
  assert.equal(r.checkStates['lint'], 'planned');
  assert.deepEqual(r.reasons, ['Required check "lint" is planned on the current candidate.',
    'Acceptance "AC-2" is not proven (planned).']);
});

test('the latest receipt wins: a later failure overrides an earlier pass on the same head', () => {
  const r = evaluateReadiness(greenInput({
    receipts: [
      receipt(unitCheck, { id: 'r1', startedAt: '2026-01-01T10:00:00.000Z' }),
      receipt(unitCheck, { id: 'r2', startedAt: '2026-01-01T10:30:00.000Z', state: 'fail', exitCode: 1 }),
      receipt(lintCheck),
    ],
  }));
  assert.equal(r.checkStates['unit'], 'fail');
  assert.equal(r.state, 'not_ready');
});

test('a later pass supersedes an earlier failure (a fixed rerun can be ready)', () => {
  const r = evaluateReadiness(greenInput({
    receipts: [
      receipt(unitCheck, { id: 'r1', startedAt: '2026-01-01T10:00:00.000Z', state: 'fail', exitCode: 1 }),
      receipt(unitCheck, { id: 'r2', startedAt: '2026-01-01T10:30:00.000Z' }),
      receipt(lintCheck),
    ],
  }));
  assert.equal(r.state, 'ready_for_owner_review');
});

test('a pass and a failure with the same timestamp resolve to the failure', () => {
  const t = '2026-01-01T10:00:00.000Z';
  const r = evaluateReadiness(greenInput({
    receipts: [
      receipt(unitCheck, { id: 'r1', startedAt: t, state: 'fail', exitCode: 1 }),
      receipt(unitCheck, { id: 'r2', startedAt: t }),
      receipt(lintCheck),
    ],
  }));
  assert.equal(r.checkStates['unit'], 'fail');
});

test('a receipt made under a different check definition is stale', () => {
  const edited = checkDef('unit', { args: ['test', '--grep', 'nothing'] });
  const r = evaluateReadiness(greenInput({ receipts: [receipt(edited), receipt(lintCheck)] }));
  assert.equal(r.checkStates['unit'], 'stale');
  assert.equal(r.state, 'not_ready');
});

test('a slice check the policy does not define is blocked and withholds ready', () => {
  const r = evaluateReadiness(greenInput({
    slice: { ...slice, checkIds: ['unit', 'lint', 'ghost'] },
  }));
  assert.equal(r.checkStates['ghost'], 'blocked');
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Check "ghost" is referenced by the slice but not defined in the project policy.']);
});

test('a non-required check that fails does not gate unless an acceptance depends on it', () => {
  const optional = checkDef('perf', { required: false });
  const r = evaluateReadiness(greenInput({
    policy: { ...policy, checks: [unitCheck, lintCheck, optional] },
    slice: { ...slice, checkIds: ['unit', 'lint', 'perf'] },
    receipts: [receipt(unitCheck), receipt(lintCheck), receipt(optional, { state: 'fail', exitCode: 1 })],
  }));
  assert.equal(r.checkStates['perf'], 'fail');
  assert.equal(r.state, 'ready_for_owner_review');
});

test('an acceptance ID with no mapped check is planned and blocks ready', () => {
  const r = evaluateReadiness(greenInput({
    map: { ...map, acceptance: [{ id: 'AC-1', text: 'a1', checkIds: ['unit'] }, { id: 'AC-2', text: 'a2', checkIds: [] }] },
  }));
  assert.equal(r.state, 'not_ready');
  assert.equal(r.acceptanceStates['AC-2'], 'planned');
  assert.deepEqual(r.reasons, ['Acceptance "AC-2" has no check mapped to it.']);
});

test('an acceptance ID absent from the map is treated as unmapped', () => {
  const r = evaluateReadiness(greenInput({ slice: { ...slice, acceptanceIds: ['AC-1', 'AC-9'] } }));
  assert.equal(r.acceptanceStates['AC-9'], 'planned');
  assert.deepEqual(r.reasons, ['Acceptance "AC-9" has no check mapped to it.']);
});

test('an acceptance mapped to an optional check that fails is not proven', () => {
  const optional = checkDef('perf', { required: false });
  const r = evaluateReadiness(greenInput({
    policy: { ...policy, checks: [unitCheck, lintCheck, optional] },
    map: { ...map, acceptance: [{ id: 'AC-1', text: 'a1', checkIds: ['unit', 'perf'] }, { id: 'AC-2', text: 'a2', checkIds: ['lint'] }] },
    receipts: [receipt(unitCheck), receipt(lintCheck), receipt(optional, { state: 'fail', exitCode: 1 })],
  }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Acceptance "AC-1" is not proven (fail).']);
});

test('a checker pass with no required checks configured is never ready', () => {
  const r = evaluateReadiness(greenInput({
    policy: { ...policy, checks: [] }, slice: { ...slice, checkIds: [], acceptanceIds: [] }, receipts: [],
    map: { ...map, acceptance: [] },
  }));
  assert.equal(r.state, 'not_ready');
  assert.ok(r.reasons.includes('No required check is configured for this slice.'));
});

test('a slice that declares no acceptance IDs is never ready', () => {
  const r = evaluateReadiness(greenInput({ slice: { ...slice, acceptanceIds: [] } }));
  assert.equal(r.state, 'not_ready');
  assert.deepEqual(r.reasons, ['Slice declares no acceptance IDs.']);
});
