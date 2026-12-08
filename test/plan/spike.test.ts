import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promoteSpike } from '../../src/plan/index.ts';
import { privateDocAssistantMap, slice } from './fixtures.ts';
import type { ProjectMap } from '../../src/domain/types.ts';

const SPIKE = { id: 'spike-ocr-1', evidencePaths: ['spikes/ocr-trial/', 'docs/spikes/ocr-notes.md'] };

function featureMap(overrides: Partial<ProjectMap> = {}): ProjectMap {
  return privateDocAssistantMap({
    size: 'feature',
    trustBoundaries: [],
    constraints: ['base: 4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'Synthetic documents only'],
    acceptance: [{ id: 'AC-1', text: 'Scanned pages yield text', checkIds: ['CHK-ocr'] }],
    slices: [slice({ id: 'S1', acceptanceIds: ['AC-1'], allowedPaths: ['src/ocr/', 'test/ocr/'], checkIds: ['CHK-ocr'] })],
    ...overrides,
  });
}

test('promotion yields an unapproved feature map that records where it came from (AF-010)', () => {
  const r = promoteSpike(SPIKE, featureMap({ approval: { approvalId: 'a', approver: 'richard', planRevision: 1, at: '2026-12-01T00:00:00.000Z' } }));
  assert.ok(r.ok, r.ok ? '' : r.errors.join('\n'));
  if (r.ok) {
    assert.equal(r.value.size, 'feature');
    assert.equal(r.value.approval, null);
    assert.deepEqual(r.value.constraints, [
      'base: 4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      'Synthetic documents only',
      'promoted-from: spike-ocr-1',
    ]);
  }
});

test('a product map may be the promotion target', () => {
  const r = promoteSpike(SPIKE, privateDocAssistantMap({
    constraints: ['base: abc1234', 'promoted-from: spike-ocr-1'],
  }));
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.size, 'product');
    assert.deepEqual(r.value.constraints, ['base: abc1234', 'promoted-from: spike-ocr-1']);
  }
});

test('a map that is still a spike is refused', () => {
  const r = promoteSpike(SPIKE, featureMap({ size: 'spike' }));
  assert.deepEqual(r, { ok: false, errors: ['promotion needs a feature or product brief, not size "spike"'] });
});

test('a map with no acceptance is refused', () => {
  const r = promoteSpike(SPIKE, featureMap({ acceptance: [], slices: [slice({ id: 'S1', allowedPaths: ['src/ocr/'] })] }));
  assert.deepEqual(r, { ok: false, errors: ['promotion needs acceptance items with source-linked checks; the map has none'] });
});

test('a map whose acceptance has no checks is refused', () => {
  const r = promoteSpike(SPIKE, featureMap({ acceptance: [{ id: 'AC-1', text: 'x', checkIds: [] }] }));
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.errors.some((e) => e.includes('AC-1') && e.includes('no check ids')));
});

test('a map with no base is refused', () => {
  const r = promoteSpike(SPIKE, featureMap({ constraints: ['Synthetic documents only'] }));
  assert.deepEqual(r, { ok: false, errors: ['promotion needs a base revision: add a constraint "base: <git revision>"'] });
});

test('reusing spike evidence as slice scope is refused until a fresh slice is made', () => {
  const r = promoteSpike(SPIKE, featureMap({
    slices: [slice({ id: 'S1', acceptanceIds: ['AC-1'], allowedPaths: ['spikes/ocr-trial/engine.ts'], checkIds: ['CHK-ocr'] })],
  }));
  assert.deepEqual(r, {
    ok: false,
    errors: ['slice S1 allowedPaths "spikes/ocr-trial/engine.ts" reuses spike evidence "spikes/ocr-trial/"; write accepted code in a fresh slice and path'],
  });
});

test('an allowed path that contains the evidence directory is also a reuse', () => {
  const r = promoteSpike(SPIKE, featureMap({
    slices: [slice({ id: 'S1', acceptanceIds: ['AC-1'], allowedPaths: ['spikes\\'], checkIds: ['CHK-ocr'] })],
  }));
  assert.equal(r.ok, false);
});

test('a sibling path with a shared name prefix is not a reuse', () => {
  const r = promoteSpike(SPIKE, featureMap({
    slices: [slice({ id: 'S1', acceptanceIds: ['AC-1'], allowedPaths: ['spikes/ocr-trial-v2/'], checkIds: ['CHK-ocr'] })],
  }));
  assert.ok(r.ok);
});
