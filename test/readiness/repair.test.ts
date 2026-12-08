import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintFinding, nextRepair } from '../../src/readiness/index.ts';
import type { CheckerFinding } from '../../src/domain/types.ts';
import { policy } from './fixtures.ts';

const finding = (over: Partial<CheckerFinding> = {}): CheckerFinding => ({
  id: 'F1', severity: 'major', summary: 's', assertion: 'expected 2 got 3', reproduction: 'npm test -- a', ...over,
});
const T0 = '2026-01-01T00:00:00.000Z';
const state = (over: Partial<{ attempts: number; findingFingerprints: string[]; startedAt: string; now: string }> = {}) =>
  ({ attempts: 1, findingFingerprints: [] as string[], startedAt: T0, now: '2026-01-01T00:10:00.000Z', ...over });

test('fingerprint ignores the finding id and summary but not severity, assertion or reproduction', () => {
  const base = fingerprintFinding(finding());
  assert.equal(fingerprintFinding(finding({ id: 'F99', summary: 'reworded' })), base);
  assert.notEqual(fingerprintFinding(finding({ severity: 'blocker' })), base);
  assert.notEqual(fingerprintFinding(finding({ assertion: 'expected 2 got 4' })), base);
  assert.notEqual(fingerprintFinding(finding({ reproduction: 'npm test -- b' })), base);
});

test('fingerprint normalises case and whitespace', () => {
  assert.equal(
    fingerprintFinding(finding({ assertion: '  Expected   2\ngot 3 ', reproduction: 'NPM test --  a' })),
    fingerprintFinding(finding()),
  );
});

test('first finding with attempts remaining sends the finding to the maker', () => {
  const f = finding();
  assert.deepEqual(nextRepair(state({ attempts: 1 }), policy, [f]), { action: 'repair', sendToMaker: [f] });
});

test('AF-020 the three-attempt cap stops before a fourth try and preserves the finding', () => {
  const f = finding();
  const r = nextRepair(state({ attempts: 3 }), policy, [f]);
  assert.equal(r.action, 'stop');
  assert.equal(r.reason, 'max_attempts');
  assert.deepEqual(r.preservedFindings, [f]);
  assert.equal(r.sendToMaker, undefined);
});

test('the second attempt of three still repairs; the cap is policy-driven', () => {
  assert.equal(nextRepair(state({ attempts: 2 }), policy, [finding()]).action, 'repair');
  assert.equal(nextRepair(state({ attempts: 2 }), { ...policy, maxAttempts: 2 }, [finding()]).reason, 'max_attempts');
});

test('an identical finding seen more than maxRepeatedFindings times stops the loop', () => {
  const f = finding();
  const fp = fingerprintFinding(f);
  assert.equal(nextRepair(state({ findingFingerprints: [fp] }), policy, [f]).action, 'repair'); // 2nd sighting, cap 2
  const r = nextRepair(state({ findingFingerprints: [fp, fp] }), policy, [f]);              // 3rd sighting
  assert.equal(r.action, 'stop');
  assert.equal(r.reason, 'repeated_finding');
  assert.deepEqual(r.preservedFindings, [f]);
});

test('a different finding does not count toward the repeat cap', () => {
  const old = fingerprintFinding(finding());
  const fresh = finding({ assertion: 'something else entirely' });
  assert.equal(nextRepair(state({ findingFingerprints: [old, old] }), policy, [fresh]).action, 'repair');
});

test('the wall-clock cap stops the loop', () => {
  const r = nextRepair(state({ now: '2026-01-01T01:00:00.000Z' }), policy, [finding()]);
  assert.equal(r.action, 'stop');
  assert.equal(r.reason, 'wall_clock');
  assert.deepEqual(r.preservedFindings, [finding()]);
});

test('just inside the wall-clock cap still repairs', () => {
  assert.equal(nextRepair(state({ now: '2026-01-01T00:59:59.999Z' }), policy, [finding()]).action, 'repair');
});

test('an unreadable clock stops the loop rather than running unbounded', () => {
  assert.equal(nextRepair(state({ now: 'not a date' }), policy, [finding()]).reason, 'wall_clock');
});

test('minor findings are not sent to the maker; with nothing to repair the loop stops without a cap reason', () => {
  const r = nextRepair(state(), policy, [finding({ severity: 'minor' })]);
  assert.deepEqual(r, { action: 'stop', preservedFindings: [finding({ severity: 'minor' })] });
});

test('only blocker and major findings are sent', () => {
  const major = finding(); const minor = finding({ id: 'F2', severity: 'minor', assertion: 'nit' });
  assert.deepEqual(nextRepair(state(), policy, [major, minor]).sendToMaker, [major]);
});
