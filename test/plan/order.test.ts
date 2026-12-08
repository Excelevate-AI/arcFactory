import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderSlices, readySlices } from '../../src/plan/index.ts';
import { privateDocAssistantMap, slice } from './fixtures.ts';

test('the fixture orders identity and tenant boundary before the answer UI', () => {
  const r = orderSlices(privateDocAssistantMap());
  assert.deepEqual(r, { ok: true, value: ['S1', 'S2', 'S3', 'S4'] });
});

test('order follows dependencies even when declared out of order, with ties by declaration order', () => {
  const map = privateDocAssistantMap();
  map.slices = [
    slice({ id: 'C', dependsOn: ['A'] }),
    slice({ id: 'B' }),
    slice({ id: 'A' }),
    slice({ id: 'D', dependsOn: ['B', 'C'] }),
  ];
  assert.deepEqual(orderSlices(map), { ok: true, value: ['B', 'A', 'C', 'D'] });
});

test('a cycle or an unknown dependency yields no order', () => {
  const cyc = privateDocAssistantMap();
  cyc.slices[0]!.dependsOn = ['S3'];
  const r = orderSlices(cyc);
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.errors[0]!.startsWith('dependency cycle: '));

  const unknown = privateDocAssistantMap();
  unknown.slices[2]!.dependsOn = ['S9'];
  assert.deepEqual(orderSlices(unknown), { ok: false, errors: ['slice S3 depends on unknown slice S9'] });
});

test('readySlices lists not-done slices whose dependencies are all done, in order', () => {
  const map = privateDocAssistantMap();
  assert.deepEqual(readySlices(map, []).map((s) => s.id), ['S1']);
  assert.deepEqual(readySlices(map, ['S1']).map((s) => s.id), ['S2']);
  assert.deepEqual(readySlices(map, ['S1', 'S2']).map((s) => s.id), ['S3']);
  assert.deepEqual(readySlices(map, ['S1', 'S2', 'S3', 'S4']).map((s) => s.id), []);
});

test('readySlices returns several independent slices in declaration order', () => {
  const map = privateDocAssistantMap();
  map.slices = [slice({ id: 'X' }), slice({ id: 'Y' }), slice({ id: 'Z', dependsOn: ['X'] })];
  assert.deepEqual(readySlices(map, []).map((s) => s.id), ['X', 'Y']);
  assert.deepEqual(readySlices(map, ['X']).map((s) => s.id), ['Y', 'Z']);
});
