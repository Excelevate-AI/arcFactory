import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStats, MIN_READY_SLICES, parseLogTolerant, renderStats } from '../../src/stats/index.ts';
import type { RunEvent } from '../../src/domain/types.ts';
import { FORBIDDEN, LogBuilder, T0 } from './fabricate.ts';

function small(): LogBuilder {
  return new LogBuilder()
    .run('S1', { repairs: 1, findings: ['major', 'minor'], verdicts: ['fail', 'pass'], receipts: ['fail', 'pass'], grants: 1, packs: [4000, 12000] })
    .run('S2', { label: 'blocked', stop: 'max_attempts', repairs: 3, findings: ['blocker'], verdicts: ['fail'], receipts: ['fail'], resumes: 1 })
    .run('S3', { repairs: 0, packs: [3000], refusals: 1 });
}

test('the arithmetic of a small fabricated log: counts per slice, findings, stop reasons, interventions and pack sizes', () => {
  const r = computeStats({ events: small().events });
  assert.equal(r.runs.count, 3);
  assert.deepEqual(r.runs, { count: 3, finished: 3, unfinished: 0 });
  assert.equal(r.slices.seen, 3);
  assert.equal(r.slices.readyForOwnerReview, 2);
  assert.deepEqual(r.slices.finalLabels, { ready_for_owner_review: 2, blocked: 1 });
  assert.equal(r.repairRounds.total, 4);
  assert.equal(r.repairRounds.slicesWithRepair, 2);
  assert.equal(r.repairRounds.onReadySlices, 1);
  assert.deepEqual(r.repairRounds.sliceCountByRounds, { '0': 1, '1': 1, '2': 0, '3 or more': 1 });
  assert.equal(r.checker.results, 4);
  assert.deepEqual(r.checker.verdicts, { fail: 2, pass: 2 });
  assert.deepEqual(r.checker.findings, { total: 3, bySeverity: { major: 1, minor: 1, blocker: 1 } });
  assert.deepEqual(r.checks, { receipts: 4, byState: { fail: 2, pass: 2 } });
  assert.deepEqual(r.stopReasons, { 'finished ready (no stop reason)': 2, max_attempts: 1 });
  assert.equal(r.interventions.approvalsGranted, 1);
  assert.equal(r.interventions.approvalsRefused, 1);
  assert.equal(r.interventions.resumes, 1);
  assert.equal(r.interventions.itemsThatWaited, 1);
  assert.equal(r.interventions.onReadySlices, 2, 'S1 grant and S3 refusal; the resume was on a blocked slice');
  assert.equal(r.interventions.holds, 'not recorded');
  assert.deepEqual(r.packs, { built: 3, withOmissions: 1, byRole: { maker: { count: 3, minBytes: 3000, maxBytes: 12000 } } });
  assert.deepEqual(r.window, { since: null, firstEvent: new Date(T0).toISOString(), lastEvent: r.window.lastEvent });
  assert.equal(r.log.eventsRead, r.log.eventsInWindow);
});

test('fewer than the minimum ready slices: counts only, no average or rate, and the text says so', () => {
  assert.equal(MIN_READY_SLICES, 5);
  const r = computeStats({ events: small().events });
  assert.equal(r.sample.enough, false);
  assert.equal(r.averages, null);
  const text = renderStats(r);
  assert.match(text, /Too few runs for any rate to mean anything: 2 slices reached ready_for_owner_review, and fewer than 5 is not enough\. Counts only; no average or rate is shown\./);
  assert.ok(!/per ready slice|mean bytes|Averages/.test(text), 'no average appears below the threshold');
  const four = new LogBuilder();
  for (const s of ['A', 'B', 'C', 'D']) four.run(s, { repairs: 1 });
  assert.equal(computeStats({ events: four.events }).averages, null);
});

test('at the minimum ready slices the averages appear, with the denominator named', () => {
  const b = new LogBuilder()
    .run('S1', { repairs: 1, grants: 1, packs: [1000] })
    .run('S2', { packs: [2000] })
    .run('S3', { repairs: 2, grants: 1, refusals: 1, packs: [3000] })
    .run('S4')
    .run('S5')
    .run('S6', { repairs: 3, resumes: 1 })
    .run('S7', { label: 'blocked', stop: 'blocked', repairs: 9, grants: 5 });
  const r = computeStats({ events: b.events });
  assert.equal(r.slices.readyForOwnerReview, 6);
  assert.equal(r.sample.enough, true);
  // repair rounds on ready slices: 1 + 0 + 2 + 0 + 0 + 3 = 6 over 6; the blocked slice is not in it. Interventions on ready: grants 2 + refusal 1 + resume 1 = 4 over 6.
  assert.deepEqual(r.averages, { repairRoundsPerReadySlice: 1, interventionsPerReadySlice: 0.67, meanPackBytes: 2000 });
  const text = renderStats(r);
  assert.match(text, /Averages over the 6 slices that reached ready/);
  assert.match(text, /slices that did not are not in the denominator/);
  assert.match(text, /repair rounds per ready slice: 1\n/);
  assert.match(text, /interventions per ready slice: 0\.67\n/);
  assert.ok(!/Too few runs/.test(text));
});

test('a slice\'s state is its LAST label in the window: ready then blocked is not ready', () => {
  const b = new LogBuilder().run('S1', { id: 'r1' }).run('S1', { id: 'r2', label: 'blocked', stop: 'blocked' });
  const r = computeStats({ events: b.events });
  assert.equal(r.slices.seen, 1);
  assert.equal(r.slices.readyForOwnerReview, 0);
});

test('--since keeps only events at or after the instant, and the window says so', () => {
  const b = small();
  const cut = new Date(T0 + 12 * 60_000);
  const r = computeStats({ events: b.events, since: cut });
  assert.equal(r.window.since, cut.toISOString());
  assert.ok(r.log.eventsInWindow < r.log.eventsRead);
  assert.ok(r.window.firstEvent !== null && Date.parse(r.window.firstEvent) >= cut.getTime());
  assert.equal(computeStats({ events: b.events, since: new Date(T0 + 10 ** 9) }).runs.count, 0);
  assert.match(renderStats(r), new RegExp(`Window: since ${cut.toISOString()}`));
});

test('an unfinished run is reported as started without a finish, never as a stop reason', () => {
  const r = computeStats({ events: new LogBuilder().run('S1', { finish: false, label: 'blocked' }).events });
  assert.deepEqual(r.runs, { count: 1, finished: 0, unfinished: 1 });
  assert.deepEqual(r.stopReasons, {});
});

test('an approval recorded twice under one waiting id counts once; unsigned approvals ignored by the ledger are not human decisions', () => {
  const b = new LogBuilder().run('S1', { grants: 1 });
  b.add('approval.granted', 'run-S1', { id: 'w-S1-0' }, 'S1');
  b.add('approval.refused', 'run-S1', { id: 'forged-9', reason: 'bad_signature' }, 'S1');
  b.add('approval.refused', 'run-S1', { id: 'forged-10', reason: 'key_unrecorded' }, 'S1');
  const r = computeStats({ events: b.events });
  assert.equal(r.interventions.approvalsGranted, 1);
  assert.equal(r.interventions.approvalsRefused, 0);
  assert.equal(r.interventions.unsignedApprovalsIgnored, 2);
});

test('an empty log reports nothing to report, with the comparison note, and no rate', () => {
  const r = computeStats({ events: [] });
  assert.deepEqual(r.runs, { count: 0, finished: 0, unfinished: 0 });
  assert.equal(r.window.firstEvent, null);
  assert.equal(r.averages, null);
  const text = renderStats(r);
  assert.match(text, /Nothing to report: the window holds no run/);
  assert.match(text, /before and after measurement/);
  assert.equal(r.packs, null);
});

test('a log from another version: unknown event types and fields are read but never counted, and log text never reaches the report', () => {
  const b = small();
  b.add('future.event', 'run-S1', { stopReason: 'better and cheaper savings', label: 'faster' }, 'S1');
  b.add('run.finished', 'run-X', { label: 'ready_for_owner_review', stopReason: 'faster, cheaper, better, big savings' }, 'SX');
  b.add('checker.result', 'run-X', { verdict: 'ROI', findings: [{ severity: 'better' }, null, 'x'] }, 'SX');
  b.add('slice.label', 'run-X', { label: 'savings' }, 'SX');
  b.add('pack.built', 'run-X', { role: 'quicker', bytes: 10 }, 'SX');
  const r = computeStats({ events: b.events });
  assert.equal(r.log.unrecognisedEventTypes, 1);
  assert.equal(r.stopReasons['unrecognised'], 1);
  assert.equal(r.slices.finalLabels['unrecognised'], 1);
  assert.equal(r.checker.verdicts['unrecognised'], 1);
  assert.equal(r.checker.findings.bySeverity['unrecognised'], 3);
  assert.ok(r.packs!.byRole['unrecognised']);
  assert.ok(!FORBIDDEN.test(JSON.stringify(r)), JSON.stringify(r));
  assert.ok(!FORBIDDEN.test(renderStats(r)));
});

test('malformed fields are tolerated: data that is null or an array, bad numbers, a missing slice id', () => {
  const events = [
    { seq: 1, ts: new Date(T0).toISOString(), type: 'run.started', runId: 'a', data: null },
    { seq: 2, ts: new Date(T0 + 1).toISOString(), type: 'pack.built', runId: 'a', data: { bytes: 'many', role: 'maker' } },
    { seq: 3, ts: new Date(T0 + 2).toISOString(), type: 'pack.built', runId: 'a', data: { bytes: -4, role: 'maker' } },
    { seq: 4, ts: new Date(T0 + 3).toISOString(), type: 'checker.result', runId: 'a', data: [] },
    { seq: 5, ts: 'not a date', type: 'note', runId: 'a', data: {} },
    { seq: 6, ts: new Date(T0 + 4).toISOString(), type: 'approval.granted', runId: 'a', data: { id: 7 } },
  ] as unknown as RunEvent[];
  const r = computeStats({ events });
  assert.equal(r.packs, null);
  assert.equal(r.runs.count, 1);
  assert.equal(r.interventions.approvalsGranted, 1);
  assert.doesNotThrow(() => renderStats(r));
  assert.equal(computeStats({ events, since: new Date(T0) }).log.eventsInWindow, 5, 'an event with no usable time is outside any window');
});

test('computing a report changes nothing it was given (pure and read-only)', () => {
  const events = small().events;
  const frozen = JSON.stringify(events);
  for (const e of events) Object.freeze(e);
  computeStats({ events, since: new Date(T0) });
  assert.equal(JSON.stringify(events), frozen);
});

test('forbidden words: no report, for any sample size, uses a word that claims a comparison; the comparison note is always present', () => {
  const big = new LogBuilder();
  for (const s of ['A', 'B', 'C', 'D', 'E', 'F']) big.run(s, { repairs: 1, grants: 1, packs: [100], findings: ['minor'] });
  const logs = [small().events, big.events, [], new LogBuilder().run('S1', { finish: false }).events];
  for (const events of logs) {
    const r = computeStats({ events });
    const text = renderStats(r);
    assert.ok(!FORBIDDEN.test(text), `forbidden word in: ${text}`);
    assert.ok(!FORBIDDEN.test(JSON.stringify(r)));
    assert.match(text, /a before and after measurement, under the same conditions, is needed before anything here can be called an improvement/);
    assert.match(text, /not a comparison/);
  }
});

test('the tolerant parser counts corrupt lines, ignores a torn tail and reads CRLF', () => {
  const good = new LogBuilder().run('S1').text();
  const [first, second] = good.split('\n') as [string, string];
  const text = `${first}\r\n{broken\n\n[1,2]\n{"type":"x"}\n${second}\n{"seq":9,"ty`;
  const p = parseLogTolerant(text);
  assert.equal(p.events.length, 2);
  assert.equal(p.corruptLines, 3);
  assert.equal(p.tornBytes, Buffer.byteLength('{"seq":9,"ty'));
  assert.deepEqual(parseLogTolerant(''), { events: [], corruptLines: 0, tornBytes: 0 });
  assert.equal(parseLogTolerant('{"type":"note","runId":"r","ts":"t","data":{}}').events.length, 0, 'no terminating newline: a torn write, not an event');
});
