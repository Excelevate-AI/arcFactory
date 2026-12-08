import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalRecordFor, approveMap, canLaunchMaker, isApproved, mapContentDigest, planApprovalState, reviseMap } from '../../src/plan/index.ts';
import { privateDocAssistantMap, slice } from './fixtures.ts';
import type { ProjectMap } from '../../src/domain/types.ts';

const AT = '2026-12-02T10:00:00.000Z';
const GRANT = { approver: 'richard', at: AT, approvalId: 'appr-1' };

function approved(map: ProjectMap = privateDocAssistantMap()): ProjectMap {
  const r = approveMap(map, GRANT);
  assert.ok(r.ok, r.ok ? '' : r.errors.join('\n'));
  return r.ok ? r.value : map;
}

/** What `plan approve` signs: the record of this exact map content. The tests below never need the key; the ledger test covers MACs. */
const recordOf = (map: ProjectMap, grant = GRANT) => approvalRecordFor(map, grant);

// --- approveMap / isApproved (AF-009)

test('the named owner approves the exact revision', () => {
  const r = approveMap(privateDocAssistantMap(), GRANT);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.value.approval, { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: AT });
    assert.equal(isApproved(r.value, [recordOf(r.value)]), true);
  }
});

// --- N12: approval is the signed record, never the block in the file

test('N12: a map with an approval block but no signed record is not approved, and the state says why and that the block is display only', () => {
  const handWritten = approved();
  assert.equal(isApproved(handWritten, []), false);
  const state = planApprovalState(handWritten, []);
  assert.equal(state.approved, false);
  assert.ok(!state.approved && /approval block/.test(state.reason) && /display only/.test(state.reason), !state.approved ? state.reason : '');
});

test('N12: an unapproved map with no block and no record says there is no approval at all', () => {
  const state = planApprovalState(privateDocAssistantMap(), []);
  assert.ok(!state.approved && /has no signed approval/.test(state.reason), !state.approved ? state.reason : '');
});

test('N12: a record for the exact revision and content approves, and names the approver', () => {
  const map = approved();
  const state = planApprovalState(map, [recordOf(map)]);
  assert.ok(state.approved);
  assert.equal(state.approved && state.record.approver, 'richard');
});

test('N12: a record for another revision does not approve this one', () => {
  const r1 = approved();
  const r2 = reviseMap(r1, { ...privateDocAssistantMap(), outcome: 'Changed.' }, { at: AT }).map;
  assert.equal(r2.revision, 2);
  assert.equal(isApproved(r2, [recordOf(r1)]), false);
  const state = planApprovalState(r2, [recordOf(r1)]);
  assert.ok(!state.approved && /revision 1/.test(state.reason) && /not 2/.test(state.reason), !state.approved ? state.reason : '');
  // The same content under another revision number is still another revision: the digest alone does not approve.
  assert.equal(isApproved(r1, [{ ...recordOf(r1), revision: 2 }]), false);
  // Even with a block copied across: the record is what counts.
  assert.equal(isApproved({ ...r2, approval: { approvalId: 'appr-1', approver: 'richard', planRevision: 2, at: AT } }, [recordOf(r1)]), false);
});

test('N12: a record whose content digest does not match the current map does not approve it, even at the same revision', () => {
  const map = approved();
  const edited = { ...map, outcome: 'Quietly changed without a new revision.' };
  assert.equal(edited.revision, map.revision);
  assert.equal(isApproved(edited, [recordOf(map)]), false);
  const state = planApprovalState(edited, [recordOf(map)]);
  assert.ok(!state.approved && /changed after/.test(state.reason), !state.approved ? state.reason : '');
});

test('N12: a record for another project does not approve this map', () => {
  const map = approved();
  assert.equal(isApproved(map, [{ ...recordOf(map), projectId: 'someone-elses-project' }]), false);
});

test('N12: the content digest ignores the approval block, so approving does not change what was approved', () => {
  const plain = privateDocAssistantMap();
  assert.equal(mapContentDigest(plain), mapContentDigest(approved(plain)));
  assert.notEqual(mapContentDigest(plain), mapContentDigest({ ...plain, constraints: [...plain.constraints, 'one more'] }));
});

test('an unapproved map and a map approved at an older revision are not approved', () => {
  assert.equal(isApproved(privateDocAssistantMap(), []), false);
  const first = approved();
  const revised = reviseMap(first, { ...privateDocAssistantMap(), outcome: 'Changed.' }, { at: AT }).map;
  assert.equal(isApproved(revised, [recordOf(first)]), false);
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
  const first = approved();
  const r = approveMap(first, { ...GRANT, approvalId: 'appr-2' }, [recordOf(first)]);
  assert.deepEqual(r, { ok: false, errors: ['revision 1 is already approved by richard (appr-1)'] });
});

// --- canLaunchMaker (AF-009)

test('a Product plan without approval never launches the maker', () => {
  const r = canLaunchMaker(privateDocAssistantMap(), 'S1', [], []);
  assert.deepEqual(r, { allowed: false, reasons: ['product plan revision 1 is not approved; drafting and research only'] });
});

test('an approved Product plan launches a dependency-ready slice', () => {
  const map = approved();
  assert.deepEqual(canLaunchMaker(map, 'S1', [], [recordOf(map)]), { allowed: true, reasons: [] });
});

test('N12: a Product map with a hand-written approval block and no signed record never launches the maker', () => {
  assert.deepEqual(canLaunchMaker(approved(), 'S1', [], []), { allowed: false, reasons: ['product plan revision 1 is not approved; drafting and research only'] });
});

test('an approval of an earlier revision does not launch the maker', () => {
  const stale = { ...privateDocAssistantMap({ revision: 2 }), approval: { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: AT } };
  const r = canLaunchMaker(stale, 'S1', [], []);
  assert.equal(r.allowed, false);
  assert.deepEqual(r.reasons, ['product plan revision 2 is not approved; drafting and research only']);
});

test('a slice with unmet dependencies is refused and the blockers are named', () => {
  const map = approved();
  const records = [recordOf(map)];
  const r = canLaunchMaker(map, 'S3', ['S1'], records);
  assert.deepEqual(r, { allowed: false, reasons: ['slice S3 is blocked by unmet dependencies: S2'] });
  assert.deepEqual(canLaunchMaker(map, 'S3', ['S1', 'S2'], records), { allowed: true, reasons: [] });
});

test('an unknown slice and an already done slice are refused', () => {
  const map = approved();
  const records = [recordOf(map)];
  assert.deepEqual(canLaunchMaker(map, 'S9', [], records), { allowed: false, reasons: ['unknown slice S9'] });
  assert.deepEqual(canLaunchMaker(map, 'S1', ['S1'], records), { allowed: false, reasons: ['slice S1 is already done'] });
});

test('reasons accumulate: unapproved and blocked', () => {
  const r = canLaunchMaker(privateDocAssistantMap(), 'S2', [], []);
  assert.equal(r.allowed, false);
  assert.equal(r.reasons.length, 2);
});

test('a scoped Feature map launches without approval when it validates (AF-009 applies the gate to Product size)', () => {
  const feature = privateDocAssistantMap({
    size: 'feature', trustBoundaries: [], slices: [slice({ id: 'F1', acceptanceIds: ['AC-1'] })],
    acceptance: [{ id: 'AC-1', text: 'Works', checkIds: ['CHK-1'] }],
  });
  assert.deepEqual(canLaunchMaker(feature, 'F1', [], []), { allowed: true, reasons: [] });
});

test('a Feature map that does not validate does not launch', () => {
  const feature = privateDocAssistantMap({
    size: 'feature', trustBoundaries: [], slices: [slice({ id: 'F1', allowedPaths: [] })], acceptance: [],
  });
  const r = canLaunchMaker(feature, 'F1', [], []);
  assert.equal(r.allowed, false);
  assert.ok(r.reasons.some((x) => x.includes('allowedPaths')));
});
