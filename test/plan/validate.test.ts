import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMap } from '../../src/plan/index.ts';
import { privateDocAssistantMap, slice } from './fixtures.ts';

function errorsOf(raw: unknown): string[] {
  const r = validateMap(raw);
  assert.equal(r.ok, false, 'expected validation to fail');
  return r.ok ? [] : r.errors;
}

test('the private-document assistant fixture is a valid map', () => {
  const r = validateMap(privateDocAssistantMap());
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.slices.length, 4);
    assert.equal(r.value.projectId, 'private-doc-assistant');
  }
});

test('unknown slice dependencies, duplicate ids and undefined acceptance ids are all reported together', () => {
  const map = privateDocAssistantMap();
  map.slices[1]!.dependsOn = ['S1', 'S9'];
  map.slices.push(slice({ id: 'S3', acceptanceIds: ['AC-77'] }));
  const errors = errorsOf(map);
  assert.ok(errors.some((e) => e.includes('S2') && e.includes('S9')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('duplicate slice id') && e.includes('S3')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('AC-77')), errors.join('\n'));
  assert.equal(errors.length, 3);
});

test('duplicate acceptance ids are reported', () => {
  const map = privateDocAssistantMap();
  map.acceptance.push({ id: 'AC-1', text: 'again', checkIds: ['CHK-x'] });
  assert.deepEqual(errorsOf(map), ['duplicate acceptance id: AC-1']);
});

test('an acceptance item with no check ids is not source-linked (AF-007)', () => {
  const map = privateDocAssistantMap();
  map.acceptance[1]!.checkIds = [];
  assert.deepEqual(errorsOf(map), ['acceptance AC-2 has no check ids; every acceptance item needs a source-linked check']);
});

test('a slice with empty allowedPaths is refused', () => {
  const map = privateDocAssistantMap();
  map.slices[3]!.allowedPaths = [];
  assert.deepEqual(errorsOf(map), ['slice S4 has empty allowedPaths; a slice needs an explicit scope']);
});

test('a dependency cycle is reported with its path', () => {
  const map = privateDocAssistantMap();
  map.slices[0]!.dependsOn = ['S2'];
  assert.deepEqual(errorsOf(map), ['dependency cycle: S1 -> S2 -> S1']);
});

test('a slice depending on itself is a cycle', () => {
  const map = privateDocAssistantMap();
  map.slices[1]!.dependsOn = ['S2'];
  assert.deepEqual(errorsOf(map), ['dependency cycle: S2 -> S2']);
});

test('a Product map with no trust boundaries is refused unless explicitly not applicable with a reason', () => {
  const none = privateDocAssistantMap({ trustBoundaries: [] });
  assert.deepEqual(errorsOf(none), [
    'product size needs trustBoundaries, or an explicit ["not_applicable: <reason>"]',
  ]);

  const bare = privateDocAssistantMap({ trustBoundaries: ['not_applicable:'] });
  assert.equal(validateMap(bare).ok, false);

  const explicit = privateDocAssistantMap({ trustBoundaries: ['not_applicable: static brochure site, no accounts or data'] });
  assert.equal(validateMap(explicit).ok, true);
});

test('a Feature map may leave trust boundaries empty', () => {
  assert.equal(validateMap(privateDocAssistantMap({ size: 'feature', trustBoundaries: [] })).ok, true);
});

test('revision must be an integer of at least 1', () => {
  assert.deepEqual(errorsOf(privateDocAssistantMap({ revision: 0 })), ['revision must be an integer >= 1, got 0']);
  assert.deepEqual(errorsOf(privateDocAssistantMap({ revision: 1.5 })), ['revision must be an integer >= 1, got 1.5']);
});

test('malformed input is reported field by field instead of throwing', () => {
  assert.deepEqual(errorsOf(null), ['map must be an object']);
  const errors = errorsOf({ projectId: '', revision: 1, job: 'dance', size: 'huge', outcome: 5, slices: 'nope' });
  assert.ok(errors.includes('projectId must be a non-empty string'));
  assert.ok(errors.some((e) => e.startsWith('job must be one of')));
  assert.ok(errors.some((e) => e.startsWith('size must be one of')));
  assert.ok(errors.includes('outcome must be a non-empty string'));
  assert.ok(errors.includes('slices must be an array'));
  assert.ok(errors.includes('acceptance must be an array'));
});

test('a malformed slice does not crash validation', () => {
  const map = privateDocAssistantMap();
  (map.slices[0] as unknown as Record<string, unknown>).dependsOn = 'S2';
  const errors = errorsOf(map);
  assert.ok(errors.includes('slice S1: dependsOn must be an array of strings'));
});

test('approval must be null or a complete record', () => {
  const bad = errorsOf(privateDocAssistantMap({ approval: { approver: 'richard' } as never }));
  assert.ok(bad.some((e) => e.startsWith('approval must be null or')));
});

test('validation returns a normalized copy, not the caller object', () => {
  const map = privateDocAssistantMap();
  const r = validateMap(map);
  assert.ok(r.ok);
  if (r.ok) {
    assert.notEqual(r.value, map);
    assert.deepEqual(r.value, map);
  }
});
