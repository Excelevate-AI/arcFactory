import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus, renderStatus } from '../../src/status/index.ts';
import { BASE, HEAD_A, MAP_PATH, NOW, lintCheck, log, map, policy, receiptData, unitCheck } from './fixtures.ts';

function passing() {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('candidate.captured', { base: BASE, head: HEAD_A }, { sliceId: 'S2', attempt: 1 });
  const u = l.push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:10:00.000Z'), { sliceId: 'S2' });
  const k = l.push('check.receipt', receiptData(lintCheck, HEAD_A, 'pass', '2026-12-06T10:11:00.000Z'), { sliceId: 'S2' });
  l.push('checker.result', { verdict: 'pass', candidateHead: HEAD_A, contextId: 'c-1' }, { sliceId: 'S2' });
  return { ...l, unit: u, lint: k };
}
const ready = { state: 'ready_for_owner_review' as const, reasons: [] };

test('an intended effect with no confirmation is blocked, withdraws ready and names the reconcile action', () => {
  const l = passing();
  const e = l.push('effect.intended', { kind: 'push_branch', target: 'origin/feat-x' }, { sliceId: 'S2', idempotencyKey: 'k-1' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: ready });
  assert.deepEqual(m.blocked, [{ kind: 'effect', what: 'push_branch on origin/feat-x', text: 'push_branch on origin/feat-x was intended but never confirmed', key: 'k-1', source: `event ${e.seq}` }]);
  assert.equal(m.ready.claim, 'withdrawn');
  assert.equal(m.slices.current?.label, 'stale');
  assert.equal(m.next.owner, 'controller');
  assert.equal(m.next.action, 'Run "arcfactory resume" to reconcile push_branch on origin/feat-x (key k-1) before anything else.');
  const text = renderStatus(m);
  assert.match(text, /BLOCKED: push_branch on origin\/feat-x was intended but never confirmed/);
  assert.match(text, /Action: Run "arcfactory resume" to reconcile/);
});

test('a confirmed effect is not pending; an unknown outcome stays blocked and says so', () => {
  const l = passing();
  l.push('effect.intended', { kind: 'write_file', target: 'docs/x.md' }, { idempotencyKey: 'k-1' });
  l.push('effect.confirmed', { kind: 'write_file', target: 'docs/x.md' }, { idempotencyKey: 'k-1' });
  assert.deepEqual(projectStatus({ map, policy, events: l.events, now: NOW, readiness: ready }).blocked, []);
  l.push('effect.intended', { kind: 'open_pr', target: 'origin/main' }, { idempotencyKey: 'k-2' });
  l.push('effect.unknown', { reason: 'process killed' }, { idempotencyKey: 'k-2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: ready });
  assert.equal(m.blocked.length, 1);
  assert.equal(m.blocked[0]!.text, 'open_pr on origin/main has an unknown outcome');
});

test('a missing map file is UNAVAILABLE: the outcome is flagged and the action restores it', () => {
  const m = projectStatus({ map, policy, events: [], now: NOW, sourceTimes: { [MAP_PATH]: { available: false } } });
  assert.equal(m.outcome.unavailable, true);
  assert.match(renderStatus(m), /Plan revision 2: UNAVAILABLE, docs\/arcfactory\/map\.json is missing/);
  assert.equal(m.next.action, 'Restore docs/arcfactory/map.json (it is the source of the outcome and plan), then run "arcfactory status" again.');
});

test('a missing receipt shows its check UNAVAILABLE, never pass, and withdraws ready', () => {
  const l = passing();
  const m = projectStatus({
    map, policy, events: l.events, now: NOW, readiness: ready,
    sourceTimes: { [`receipt:${(l.unit.data as { id: string }).id}`]: { available: false } },
  });
  assert.equal(m.checks.find((c) => c.id === 'unit')!.state, 'unavailable');
  assert.equal(m.checks.find((c) => c.id === 'lint')!.state, 'pass');
  assert.equal(m.ready.claim, 'withdrawn');
  assert.ok(m.ready.reasons.includes('check unit is unavailable'));
  const text = renderStatus(m);
  assert.match(text, /unit: UNAVAILABLE/);
  assert.doesNotMatch(text, /unit: pass/);
});

test('source times of available artifacts are reported', () => {
  const m = projectStatus({
    map, policy, events: [], now: NOW,
    sourceTimes: { [MAP_PATH]: { available: true, at: '2026-12-05T08:00:00.000Z' } },
  });
  assert.deepEqual(m.sourceTime.sources, [{ source: MAP_PATH, available: true, at: '2026-12-05T08:00:00.000Z' }]);
  assert.match(renderStatus(m), /docs\/arcfactory\/map\.json: available, modified 2026-12-05T08:00:00\.000Z/);
});

test('an unknown-outcome effect needs the owner: the action is the exact reconcile instruction, not "run resume" again', () => {
  const l = passing();
  const instruction = 'Verify on the provider whether a pull request for origin/feat-x exists. If it does, run "arcfactory resume" again with a provider probe that can read it back; if it does not, nothing was opened.';
  l.push('effect.intended', { kind: 'pr.open', target: 'origin/feat-x' }, { sliceId: 'S2', idempotencyKey: 'k-9' });
  l.push('effect.unknown', { reconciled: false, reason: 'no provider readback available', instruction }, { sliceId: 'S2', idempotencyKey: 'k-9' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: ready });
  assert.equal(m.next.owner, 'richard');
  assert.equal(m.next.action, `Reconcile pr.open on origin/feat-x by hand (effect key k-9): ${instruction}`);
  assert.doesNotMatch(m.next.action, /^Run "arcfactory resume" to reconcile/);
  assert.match(renderStatus(m), /Action: Reconcile pr\.open on origin\/feat-x by hand/);
});

test('an unknown-outcome effect with no recorded instruction still names a manual verification and the key', () => {
  const l = passing();
  l.push('effect.intended', { kind: 'open_pr', target: 'origin/main' }, { sliceId: 'S2', idempotencyKey: 'k-2' });
  l.push('effect.unknown', { reason: 'process killed' }, { sliceId: 'S2', idempotencyKey: 'k-2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW, readiness: ready });
  assert.equal(m.next.owner, 'richard');
  assert.equal(m.next.action, 'Reconcile open_pr on origin/main by hand (effect key k-2): verify whether it happened; arcFactory cannot read this effect back and never repeats it. Then run "arcfactory resume".');
});
