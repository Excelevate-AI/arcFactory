// The floor splits each slice into "Checked" (ran and answered) and "Not checked" (did not run or gave no answer), the way the proof packet does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proofOf } from '../../src/floor/proof.ts';
import { buildFloorModel } from '../../src/floor/model.ts';
import { renderFloorFragment } from '../../src/floor/render.ts';
import type { CheckChip, FloorSlice, JudgeView } from '../../src/floor/types.ts';
import { BASE, NOW, receiptData, unitCheck } from '../status/fixtures.ts';
import type { CheckDefinition, ProjectMap, ProjectPolicy, RunEvent } from '../../src/domain/types.ts';

const none = { seqs: [], basis: 'absence' as const };
const chip = (id: string, state: CheckChip['state']): CheckChip => ({ id, state, word: state, observedAt: null, cause: null, receiptId: null, cite: none });
const noChecker: FloorSlice['checker'] = { state: 'none', word: 'not run yet', counts: { blocker: 0, major: 0, minor: 0 }, findings: [], blockedReason: null, cite: none };
const jv = (verdict: JudgeView['verdict'], over: Partial<JudgeView> = {}): JudgeView => ({ checkId: 'hidden', verdict, word: verdict, requirements: ['FR-1'], reason: null, unmet: [], cite: none, ...over });

test('a pass and a fail are Checked; blocked, stale, unavailable, planned and not applicable are Not checked; each item is in exactly one list', () => {
  const states: CheckChip['state'][] = ['pass', 'fail', 'blocked', 'stale', 'unavailable', 'planned', 'not_applicable'];
  const p = proofOf(states.map((s) => chip(`c-${s}`, s)), undefined, noChecker);
  assert.deepEqual(p.checked.map((l) => l.what), ['check c-pass', 'check c-fail']);
  assert.deepEqual(p.notChecked.map((l) => l.what), ['check c-blocked', 'check c-stale', 'check c-unavailable', 'check c-planned', 'check c-not_applicable', 'independent checker']);
  const all = [...p.checked, ...p.notChecked].map((l) => l.what);
  assert.equal(new Set(all).size, all.length);
});

test('a judge could_not_check, stale or not-run verdict is never Checked; a judge fail is Checked and says which requirements were unmet', () => {
  for (const v of ['could_not_check', 'stale', 'planned', 'unavailable'] as const) {
    const p = proofOf([chip('hidden', 'blocked')], [jv(v, { reason: v === 'could_not_check' ? 'image_unavailable' : null })], noChecker);
    assert.equal(p.checked.length, 0, v);
    assert.ok(p.notChecked.some((l) => l.what.startsWith('hidden-test check hidden')), v);
  }
  const failed = proofOf([chip('hidden', 'fail')], [jv('fail', { unmet: [{ requirementId: 'FR-1', category: 'assertion_failed' }] })], noChecker);
  assert.equal(failed.checked.length, 1);
  assert.match(failed.checked[0]!.result, /failed \(FR-1: assertion_failed\)/);
  assert.equal(failed.notChecked.some((l) => l.what.includes('hidden')), false, 'the judge check is not also listed as an ordinary check');
});

test('the checker is Checked only when it passed or failed; blocked, stale and not run are Not checked', () => {
  const k = (state: FloorSlice['checker']['state'], blockedReason: string | null = null): FloorSlice['checker'] => ({ ...noChecker, state, word: state, blockedReason });
  assert.equal(proofOf([], undefined, k('pass')).checked.length, 1);
  assert.equal(proofOf([], undefined, k('fail')).checked.length, 1);
  for (const s of ['none', 'blocked', 'stale'] as const) assert.equal(proofOf([], undefined, k(s)).checked.length, 0, s);
  assert.match(proofOf([], undefined, k('blocked', 'out of budget')).notChecked[0]!.result, /out of budget/);
});

const policy: ProjectPolicy = {
  projectId: 'proof-floor', arcstackVersion: '1.2.3', checks: [unitCheck as CheckDefinition], maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000,
  allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [], repositoryClass: 'internal',
};
const map: ProjectMap = {
  projectId: 'proof-floor', revision: 1, job: 'build', size: 'feature', outcome: 'x', constraints: [], trustBoundaries: [],
  acceptance: [{ id: 'AC-1', text: 'works', checkIds: ['unit'] }],
  slices: [{ id: 'S1', title: 'One', goal: 'g', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/'], allowedData: [], checkIds: ['unit'], owner: 'richard' }, { id: 'S2', title: 'Two', goal: 'g', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/'], allowedData: [], checkIds: ['unit'], owner: 'richard' }], approval: null,
};

test('in a built floor: a slice with a passing receipt lists the check under Checked and the absent checker under Not checked; an unstarted slice lists everything under Not checked; the page shows both, with counts on the card', () => {
  const HEAD = 'abcdef1' + '2'.repeat(33);
  const events: RunEvent[] = [];
  const push = (type: RunEvent['type'], data: Record<string, unknown>, extra: Partial<RunEvent> = {}) =>
    events.push({ seq: events.length + 1, ts: new Date(Date.UTC(2026, 11, 6, 9, 0, events.length + 1)).toISOString(), type, data, runId: 'run-S1', sliceId: 'S1', ...extra });
  push('run.started', { mode: 'guided' });
  push('slice.admitted', { owner: 'richard', planRevision: 1, size: 'feature', requiredGates: [], mode: 'guided' });
  push('candidate.captured', { base: BASE, head: HEAD, changedPaths: ['src/a.ts'] }, { attempt: 1 });
  push('check.receipt', receiptData(unitCheck as CheckDefinition, HEAD, 'pass', '2026-12-06T09:30:00.000Z'), { attempt: 1 });
  const model = buildFloorModel({ policy, map, events, now: NOW });
  const s1 = model.slices.find((s) => s.id === 'S1')!;
  const s2 = model.slices.find((s) => s.id === 'S2')!;
  assert.deepEqual(s1.proof.checked.map((l) => l.what), ['check unit']);
  assert.deepEqual(s1.proof.notChecked.map((l) => l.what), ['independent checker']);
  assert.deepEqual(s2.proof.checked, []);
  assert.deepEqual(s2.proof.notChecked.map((l) => l.what), ['check unit', 'independent checker']);
  const html = renderFloorFragment(model);
  assert.match(html, /Checked <strong>1<\/strong> &middot; Not checked <strong>1<\/strong>/);
  assert.match(html, /Checked<\/p>/);
  assert.match(html, /Not checked<\/p>/);
  assert.doesNotMatch(html, /<form|style=|onclick=/);
});
