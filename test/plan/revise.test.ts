import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviseMap } from '../../src/plan/index.ts';
import { privateDocAssistantMap } from './fixtures.ts';
import type { ProjectMap } from '../../src/domain/types.ts';

const AT = '2026-12-02T10:00:00.000Z';

function approvedAt1(): ProjectMap {
  return privateDocAssistantMap({ approval: { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: '2026-12-01T09:00:00.000Z' } });
}

test('a no-op revision keeps the revision and the approval', () => {
  const prev = approvedAt1();
  const { map, impact } = reviseMap(prev, structuredClone(prev), { at: AT });
  assert.equal(map.revision, 1);
  assert.deepEqual(map.approval, prev.approval);
  assert.deepEqual(impact, {
    affectedSliceIds: [], affectedAcceptanceIds: [], changedFields: [], invalidatesApproval: false, at: AT,
  });
});

test('changing one acceptance item bumps the revision, voids approval and names the affected slices', () => {
  const prev = approvedAt1();
  const next = structuredClone(prev);
  next.acceptance[3]!.text = 'The answer screen also shows the document title for permitted reads.';
  const { map, impact } = reviseMap(prev, next, { at: AT });
  assert.equal(map.revision, 2);
  assert.equal(map.approval, null);
  assert.deepEqual(impact, {
    affectedSliceIds: ['S4'],
    affectedAcceptanceIds: ['AC-4'],
    changedFields: ['acceptance'],
    invalidatesApproval: true,
    at: AT,
  });
});

test('a changed denial case affects its slice and everything that depends on it (AF-008)', () => {
  const prev = approvedAt1();
  const next = structuredClone(prev);
  next.acceptance[1]!.text = 'A user from another team receives no excerpt, no title and no result count.';
  const { map, impact } = reviseMap(prev, next, { at: AT });
  assert.equal(map.revision, 2);
  assert.deepEqual(impact.affectedSliceIds, ['S1', 'S2', 'S3', 'S4']);
  assert.deepEqual(impact.affectedAcceptanceIds, ['AC-1', 'AC-2', 'AC-3', 'AC-4']);
});

test('changing a slice affects it and its transitive dependents only', () => {
  const prev = approvedAt1();
  const next = structuredClone(prev);
  next.slices[2]!.allowedPaths = ['src/api/', 'src/shared/'];
  const { impact } = reviseMap(prev, next, { at: AT });
  assert.deepEqual(impact.affectedSliceIds, ['S3', 'S4']);
  assert.deepEqual(impact.affectedAcceptanceIds, ['AC-3', 'AC-4']);
  assert.deepEqual(impact.changedFields, ['slices']);
});

test('every material field is reported by name, in a fixed order', () => {
  const prev = approvedAt1();
  const next = structuredClone(prev);
  next.job = 'improve';
  next.size = 'feature';
  next.outcome = 'A different outcome.';
  next.constraints = [...next.constraints, 'Budget cap'];
  next.trustBoundaries = ['Only the tenant boundary'];
  const { impact } = reviseMap(prev, next, { at: AT });
  assert.deepEqual(impact.changedFields, ['job', 'size', 'outcome', 'constraints', 'trustBoundaries']);
});

test('an unapproved proposal still gets a new revision but nothing to invalidate', () => {
  const prev = privateDocAssistantMap();
  const next = structuredClone(prev);
  next.outcome = 'Narrower outcome.';
  const { map, impact } = reviseMap(prev, next, { at: AT });
  assert.equal(map.revision, 2);
  assert.equal(impact.invalidatesApproval, false);
});

test('a revision cannot smuggle in an approval or change the project id or revision', () => {
  const prev = approvedAt1();
  const next = structuredClone(prev);
  next.outcome = 'New outcome.';
  next.revision = 40;
  next.projectId = 'other';
  next.approval = { approvalId: 'x', approver: 'richard', planRevision: 40, at: AT };
  const { map } = reviseMap(prev, next, { at: AT });
  assert.equal(map.revision, 2);
  assert.equal(map.projectId, 'private-doc-assistant');
  assert.equal(map.approval, null);
});

test('removed slices are reported and their dependents are affected', () => {
  const prev = approvedAt1();
  const next = structuredClone(prev);
  next.slices = next.slices.filter((s) => s.id !== 'S2');
  next.slices[2]!.dependsOn = ['S1'];
  const { impact } = reviseMap(prev, next, { at: AT });
  assert.deepEqual(impact.affectedSliceIds, ['S3', 'S4', 'S2']);
});
