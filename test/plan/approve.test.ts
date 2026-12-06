import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approveMap, canLaunchMaker, isApproved, reviseMap } from '../../src/plan/index.ts';
import { privateDocAssistantMap, slice } from './fixtures.ts';
import type { ProjectMap } from '../../src/domain/types.ts';

const AT = '2026-12-02T10:00:00.000Z';
const GRANT = { approver: 'richard', at: AT, approvalId: 'appr-1' };

function approved(map: ProjectMap = privateDocAssistantMap()): ProjectMap {
  const r = approveMap(map, GRANT);
  assert.ok(r.ok, r.ok ? '' : r.errors.join('\n'));
  return r.ok ? r.value : map;
}

// --- approveMap / isApproved (AF-009)

test('the named owner approves the exact revision', () => {
  const r = approveMap(privateDocAssistantMap(), GRANT);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.value.approval, { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: AT });
    assert.equal(isApproved(r.value), true);
  }
});

test('an unapproved map and a map approved at an older revision are not approved', () => {
  assert.equal(isApproved(privateDocAssistantMap()), false);
  const revised = reviseMap(approved(), { ...privateDocAssistantMap(), outcome: 'Changed.' }, { at: AT }).map;
  assert.equal(isApproved(revised), false);
  assert.equal(isApproved({ ...revised, approval: { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: AT } }), false);
});

test('someone who is not a slice owner or allowed approver cannot approve', () => {
  const r = approveMap(privateDocAssistantMap(), { ...GRANT, approver: 'mallory' });
  assert.deepEqual(r, { ok: false, errors: ['approver "mallory" is not a named owner of this map (owners: richard)'] });
});

test('an explicitly allowed approver may approve', () => {
  const r = approveMap(privateDocAssistantMap(), { ...GRANT, approver: 'priya', allowedApprovers: ['priya'] });
  assert.ok(r.ok);
});

test('an invalid map cannot be approved and the validation errors are returned', () => {
  const map = privateDocAssistantMap();
  map.slices[0]!.allowedPaths = [];
  const r = approveMap(map, GRANT);
  assert.deepEqual(r, { ok: false, errors: ['slice S1 has empty allowedPaths; a slice needs an explicit scope'] });
});

test('an empty approval id or approver is refused', () => {
  const r = approveMap(privateDocAssistantMap(), { approver: '', at: AT, approvalId: '' });
  assert.equal(r.ok, false);
});

test('approving an already approved revision is refused rather than silently replacing the record', () => {
  const r = approveMap(approved(), { ...GRANT, approvalId: 'appr-2' });
  assert.deepEqual(r, { ok: false, errors: ['revision 1 is already approved by richard (appr-1)'] });
});

// --- canLaunchMaker (AF-009)

test('a Product plan without approval never launches the maker', () => {
  const r = canLaunchMaker(privateDocAssistantMap(), 'S1', []);
  assert.deepEqual(r, { allowed: false, reasons: ['product plan revision 1 is not approved; drafting and research only'] });
});

test('an approved Product plan launches a dependency-ready slice', () => {
  assert.deepEqual(canLaunchMaker(approved(), 'S1', []), { allowed: true, reasons: [] });
});

test('an approval of an earlier revision does not launch the maker', () => {
  const stale = { ...privateDocAssistantMap({ revision: 2 }), approval: { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: AT } };
  const r = canLaunchMaker(stale, 'S1', []);
  assert.equal(r.allowed, false);
  assert.deepEqual(r.reasons, ['product plan revision 2 is not approved; drafting and research only']);
});

test('a slice with unmet dependencies is refused and the blockers are named', () => {
  const r = canLaunchMaker(approved(), 'S3', ['S1']);
  assert.deepEqual(r, { allowed: false, reasons: ['slice S3 is blocked by unmet dependencies: S2'] });
  assert.deepEqual(canLaunchMaker(approved(), 'S3', ['S1', 'S2']), { allowed: true, reasons: [] });
});

test('an unknown slice and an already done slice are refused', () => {
  assert.deepEqual(canLaunchMaker(approved(), 'S9', []), { allowed: false, reasons: ['unknown slice S9'] });
  assert.deepEqual(canLaunchMaker(approved(), 'S1', ['S1']), { allowed: false, reasons: ['slice S1 is already done'] });
});

test('reasons accumulate: unapproved and blocked', () => {
  const r = canLaunchMaker(privateDocAssistantMap(), 'S2', []);
  assert.equal(r.allowed, false);
  assert.equal(r.reasons.length, 2);
});

test('a scoped Feature map launches without approval when it validates (AF-009 applies the gate to Product size)', () => {
  const feature = privateDocAssistantMap({
    size: 'feature', trustBoundaries: [], slices: [slice({ id: 'F1', acceptanceIds: ['AC-1'] })],
    acceptance: [{ id: 'AC-1', text: 'Works', checkIds: ['CHK-1'] }],
  });
  assert.deepEqual(canLaunchMaker(feature, 'F1', []), { allowed: true, reasons: [] });
});

test('a Feature map that does not validate does not launch', () => {
  const feature = privateDocAssistantMap({
    size: 'feature', trustBoundaries: [], slices: [slice({ id: 'F1', allowedPaths: [] })], acceptance: [],
  });
  const r = canLaunchMaker(feature, 'F1', []);
  assert.equal(r.allowed, false);
  assert.ok(r.reasons.some((x) => x.includes('allowedPaths')));
});
