import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus, renderStatus } from '../../src/status/index.ts';
import type { StatusModel } from '../../src/status/index.ts';
import { BASE, HEAD_A, HEAD_B, NOW, lintCheck, log, map, policy, receiptData, unitCheck } from './fixtures.ts';

/** S2 admitted with a candidate at HEAD_A; the caller adds receipts and more events. */
function s2() {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('candidate.captured', { base: BASE, head: HEAD_A }, { sliceId: 'S2', attempt: 1 });
  return l;
}
const states = (m: StatusModel) => Object.fromEntries(m.checks.map((c) => [c.id, c.state]));

test('every check state is distinct: planned, pass, fail, blocked', () => {
  const l = s2();
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  const m1 = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.deepEqual(states(m1), { unit: 'pass', lint: 'planned' });
  assert.equal(m1.checks[1]!.observedAt, null);

  l.push('check.receipt', receiptData(lintCheck, HEAD_A, 'blocked', '2026-12-06T10:11:00.000Z', { cause: 'spawn_error' }), { sliceId: 'S2' });
  const m2 = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.deepEqual(states(m2), { unit: 'pass', lint: 'blocked' });
  assert.equal(m2.checks[1]!.cause, 'spawn_error');
  assert.match(renderStatus(m2), /lint: blocked \(spawn_error\), observed 2026-12-06T10:11:00.000Z/);
});

test('only the required checks of the current slice are listed', () => {
  const m = projectStatus({ map, policy, events: s2().events, now: NOW });
  assert.deepEqual(m.checks.map((c) => c.id), ['unit', 'lint']);
});

test('the latest receipt for the current head wins', () => {
  const l = s2();
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'fail', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:20:00.000Z', { id: 'r-2' }), { sliceId: 'S2' });
  assert.equal(states(projectStatus({ map, policy, events: l.events, now: NOW }))['unit'], 'pass');
});

test('a receipt for a different check definition is stale, not pass', () => {
  const l = s2();
  l.push('check.receipt', receiptData({ ...unitCheck, args: ['--other'] }, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  assert.equal(states(projectStatus({ map, policy, events: l.events, now: NOW }))['unit'], 'stale');
});

test('a later candidate.captured makes the earlier head superseded and its receipts stale', () => {
  const l = s2();
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  l.push('check.receipt', receiptData(lintCheck, HEAD_A, 'pass', '2026-12-06T10:11:00.000Z'), { sliceId: 'S2' });
  l.push('candidate.captured', { base: BASE, head: HEAD_B }, { sliceId: 'S2', attempt: 2 });
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(m.candidate.head, HEAD_B);
  assert.equal(m.candidate.attempt, 2);
  assert.deepEqual(m.candidate.supersededHeads, [HEAD_A]);
  assert.deepEqual(states(m), { unit: 'stale', lint: 'stale' });
  assert.match(renderStatus(m), /unit: stale/);
});

test('candidate.invalidated shows the candidate as invalidated and every observed check as stale', () => {
  const l = s2();
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  const inv = l.push('candidate.invalidated', { head: HEAD_A, reason: 'worktree changed' }, { sliceId: 'S2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(m.candidate.state, 'invalidated');
  assert.deepEqual(states(m), { unit: 'stale', lint: 'planned' });
  const text = renderStatus(m);
  assert.match(text, /Candidate: base 1111111 head abcdef1 \(attempt 1\) INVALIDATED/);
  assert.equal(m.candidate.source, `event ${inv.seq}`);
});

test('an invalidation of an older head does not invalidate a newer candidate', () => {
  const l = s2();
  l.push('candidate.captured', { base: BASE, head: HEAD_B }, { sliceId: 'S2', attempt: 2 });
  l.push('candidate.invalidated', { head: HEAD_A }, { sliceId: 'S2' });
  assert.equal(projectStatus({ map, policy, events: l.events, now: NOW }).candidate.state, 'current');
});

function allPass(l: ReturnType<typeof s2>) {
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  l.push('check.receipt', receiptData(lintCheck, HEAD_A, 'pass', '2026-12-06T10:11:00.000Z'), { sliceId: 'S2' });
  l.push('checker.result', { verdict: 'pass', candidateHead: HEAD_A, contextId: 'c-1' }, { sliceId: 'S2' });
}
const readyInput = { state: 'ready_for_owner_review' as const, reasons: [] };

test('ready needs the readiness verdict plus fresh passing checks and a passing checker, and is labelled as not accepted', () => {
  const l = s2();
  allPass(l);
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: readyInput });
  assert.equal(m.ready.claim, 'ready_for_owner_review');
  assert.equal(m.slices.current?.label, 'ready_for_owner_review');
  assert.match(renderStatus(m), /Ready: READY FOR OWNER REVIEW \(not accepted, not merged, not deployed\)/);
  // a passing event log alone is not enough: status never grants ready by itself
  const alone = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(alone.ready.claim, 'not_ready');
});

test('a ready claim is withdrawn when the head is superseded, and the label becomes stale', () => {
  const l = s2();
  allPass(l);
  l.push('slice.label', { label: 'ready_for_owner_review' }, { sliceId: 'S2' });
  l.push('candidate.captured', { base: BASE, head: HEAD_B }, { sliceId: 'S2', attempt: 2 });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: readyInput });
  assert.equal(m.ready.claim, 'withdrawn');
  assert.equal(m.slices.current?.label, 'stale');
  assert.ok(m.ready.reasons.includes('check unit is stale'), m.ready.reasons.join('|'));
  assert.match(renderStatus(m), /Ready: WITHDRAWN/);
  assert.doesNotMatch(renderStatus(m), /Ready: READY/);
});

test('a ready label written before the candidate changed is withdrawn even without a readiness input', () => {
  const l = s2();
  allPass(l);
  const label = l.push('slice.label', { label: 'ready_for_owner_review' }, { sliceId: 'S2' });
  const inv = l.push('candidate.invalidated', { head: HEAD_A }, { sliceId: 'S2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(m.ready.claim, 'withdrawn');
  assert.ok(m.ready.reasons.includes(`ready label (event ${label.seq}) predates the candidate change (event ${inv.seq})`));
});

test('a checker result for another head is stale and does not support ready', () => {
  const l = s2();
  allPass(l);
  l.push('checker.result', { verdict: 'pass', candidateHead: HEAD_B, contextId: 'c-2' }, { sliceId: 'S2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: readyInput });
  assert.equal(m.checker.state, 'stale');
  assert.equal(m.ready.claim, 'withdrawn');
});

test('readiness reasons are carried when the verdict is not ready', () => {
  const m = projectStatus({ map, policy, events: s2().events, now: NOW, readiness: { state: 'not_ready', reasons: ['No checker result exists for this candidate.'] } });
  assert.equal(m.ready.claim, 'not_ready');
  assert.deepEqual(m.ready.reasons, ['No checker result exists for this candidate.']);
});

test('a stale CI result is a blocked check whose cause and next action name the stale CI result', () => {
  const l = s2();
  l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  l.push('check.receipt', receiptData(lintCheck, HEAD_A, 'blocked', '2026-12-06T10:11:00.000Z', { cause: 'ci_stale' }), { sliceId: 'S2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(m.checks[1]!.cause, 'ci_stale');
  assert.match(renderStatus(m), /lint: blocked \(ci_stale\)/);
  assert.match(m.next.action, /^Re-run CI for check lint on the current candidate: its result is stale/);
});
