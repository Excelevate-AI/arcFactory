import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalSignedPayload, openWaiting, planApprovalPayload, readApprovalLedger } from '../../src/policy/index.ts';
import type { PlanApprovalRecord } from '../../src/policy/index.ts';
import type { Approval, RunEvent } from '../../src/domain/types.ts';

const HEAD = 'a'.repeat(40);
const approval = (id: string): Approval => ({ id, approver: 'richard', action: 'export_packet', target: '/repo/out', scope: 'slice:S1', candidateHead: HEAD, planRevision: 1, runId: 'run-1', grantedAt: 't0', expiresAt: 't1' });
let seq = 0;
const ev = (type: RunEvent['type'], data: Record<string, unknown>, over: Partial<RunEvent> = {}): RunEvent => ({ seq: ++seq, ts: 't', type, runId: 'run-1', sliceId: 'S1', data, ...over });
const check = (a: Approval, mac: unknown) => mac === `mac-of-${a.id}`;

test('only signed approvals are returned; unsigned, mis-signed and malformed ones are reported as bad_signature and count as absent', () => {
  seq = 0;
  const events = [
    ev('approval.granted', { id: 'w1', approvalId: 'good', approval: approval('good'), approvalMac: 'mac-of-good' }),
    ev('approval.granted', { id: 'w2', approvalId: 'unsigned', approval: approval('unsigned') }),
    ev('approval.granted', { id: 'w3', approvalId: 'swapped', approval: approval('swapped'), approvalMac: 'mac-of-good' }),
    ev('approval.granted', { id: 'w4', approval: { id: 'x' }, approvalMac: 'mac-of-x' }),
    ev('approval.granted', { id: 'w5', approvalId: 'ghost' }),
  ];
  const ledger = readApprovalLedger(events, check);
  assert.deepEqual(ledger.approvals.map((a) => a.id), ['good']);
  assert.deepEqual(ledger.forged.map((f) => [f.seq, f.claims, f.reason]), [[2, 'unsigned', 'bad_signature'], [3, 'swapped', 'bad_signature'], [4, 'w4', 'bad_signature'], [5, 'ghost', 'bad_signature']]);
  assert.deepEqual(events.map((e) => ledger.settles(e)), [true, false, false, false, false]);
});

test('a bare controller record settles only when the approval it names is authentic', () => {
  seq = 0;
  const events = [
    ev('approval.granted', { id: 'w1', approvalId: 'good', approval: approval('good'), approvalMac: 'mac-of-good' }),
    ev('approval.granted', { id: 'w2', approvalId: 'good', action: 'export_packet' }),
    ev('approval.granted', { id: 'w3', action: 'push' }),
  ];
  const ledger = readApprovalLedger(events, check);
  assert.deepEqual(events.map((e) => ledger.settles(e)), [true, true, false]);
  assert.equal(ledger.forged.length, 0, 'a bare record naming nothing is not an attempt to forge');
});

test('without a signature check every well-formed approval is returned and every record settles (library callers that trust their events)', () => {
  seq = 0;
  const events = [ev('approval.granted', { id: 'w1', approval: approval('a1') })];
  const ledger = readApprovalLedger(events);
  assert.equal(ledger.approvals.length, 1);
  assert.equal(ledger.settles(events[0]!), true);
});

test('openWaiting: a forged approval does not settle a waiting item, a refused/resolves event does', () => {
  seq = 0;
  const events = [
    ev('approval.waiting', { id: 'w1', action: 'export_packet', target: '/repo/out', candidateHead: HEAD }),
    ev('approval.waiting', { id: 'w2', action: 'push', target: 'x' }),
    ev('decision.queued', { id: 'd1', question: 'q' }),
    ev('approval.granted', { id: 'w1', approvalId: 'f', approval: approval('f') }),
    ev('approval.refused', { id: 'w2', reason: 'no' }),
    ev('note', { resolves: 'd1' }),
  ];
  const open = openWaiting(events, readApprovalLedger(events, check)).map((e) => e.data['id']);
  assert.deepEqual(open, ['w1']);
  assert.deepEqual(openWaiting(events, readApprovalLedger(events)).map((e) => e.data['id']), []);
});

test('openWaiting: a later packet.exported for the same run, slice and candidate under the target settles an export_packet waiting item', () => {
  seq = 0;
  const waiting = ev('approval.waiting', { id: 'w1', action: 'export_packet', target: '/repo/out', candidateHead: HEAD });
  const none = readApprovalLedger([waiting], check);
  const exportedAt = (directory: string, over: Partial<RunEvent> = {}, head = HEAD) => ev('packet.exported', { directory, head, files: 3 }, over);
  const open = (...xs: RunEvent[]) => openWaiting([waiting, ...xs], readApprovalLedger([waiting, ...xs], check)).length;
  assert.equal(open(), 1);
  assert.equal(open(exportedAt('/repo/out/S1-aaaaaaa')), 0);
  assert.equal(open(exportedAt('/repo/out/team-a/S1-aaaaaaa')), 0, 'a sub-directory of the approved destination');
  assert.equal(open(exportedAt('/repo/other/S1-aaaaaaa')), 1, 'a different destination');
  assert.equal(open(exportedAt('/repo/out-evil/S1-aaaaaaa')), 1, 'a sibling that merely shares a prefix');
  assert.equal(open(exportedAt('/repo/out/S1-bbbbbbb', {}, 'b'.repeat(40))), 1, 'a different candidate');
  assert.equal(open(exportedAt('/repo/out/S1-aaaaaaa', { sliceId: 'S2' })), 1, 'a different slice');
  assert.equal(open(exportedAt('/repo/out/S1-aaaaaaa', { runId: 'run-2' })), 1, 'a different run');
  assert.ok(none);
});

test('N11: the signature covers the whole event payload, so a signed approval cannot be moved onto another waiting id or have a field changed', () => {
  const sign = (signed: unknown) => `sig:${JSON.stringify(signed)}`;
  const strict = (_a: Approval, mac: unknown, signed?: unknown) => signed !== undefined && mac === sign(signed);
  const data = { id: 'w1', approvalId: 'good', action: 'export_packet', target: '/repo/out', candidateHead: HEAD, approval: approval('good') };
  const signedEvent = (d: Record<string, unknown>) => ev('approval.granted', { ...d, approvalMac: sign(approvalSignedPayload(d)) });
  const good = signedEvent(data);
  assert.equal(readApprovalLedger([good], strict).approvals.length, 1, 'positive control');
  const moved = ev('approval.granted', { ...good.data, id: 'w-other' });
  const retargeted = ev('approval.granted', { ...good.data, target: '/elsewhere' });
  const extra = ev('approval.granted', { ...good.data, resolves: 'w-other' });
  const ledger = readApprovalLedger([moved, retargeted, extra], strict);
  assert.equal(ledger.approvals.length, 0);
  assert.equal(ledger.forged.length, 3);
  assert.equal(ledger.settles(moved), false);
});

// --- N12: the signed plan.approved record is read through the same ledger

const planRecord = (over: Partial<PlanApprovalRecord> = {}): PlanApprovalRecord => ({ projectId: 'p1', revision: 1, approver: 'richard', approvalId: 'plan-1', at: 't0', mapDigest: 'd'.repeat(64), ...over });
// A stand-in for the key holder: a MAC is "valid" only when it is exactly `ok:` plus the canonical payload it covers.
const planMac = (r: PlanApprovalRecord): string => `ok:${JSON.stringify(planApprovalPayload(r))}`;
const planCheck = (_a: Approval, mac: unknown, signed?: unknown) => signed !== undefined && mac === `ok:${JSON.stringify(signed)}`;
const planEvent = (r: PlanApprovalRecord, mac: unknown = planMac(r)) => ev('plan.approved', { ...r, approvalMac: mac }, { runId: `plan-r${r.revision}` });

test('N12: a plan.approved record whose MAC covers every field, mapDigest included, is returned; edits to any field make it absent', () => {
  seq = 0;
  const good = planRecord();
  const events = [
    planEvent(good),
    planEvent(planRecord({ approvalId: 'unsigned' }), null),
    planEvent(planRecord({ approvalId: 'swapped-digest' }), planMac(planRecord({ approvalId: 'swapped-digest', mapDigest: 'e'.repeat(64) }))),
    planEvent(planRecord({ approvalId: 'other-revision', revision: 2 }), planMac(planRecord({ approvalId: 'other-revision', revision: 1 }))),
    planEvent(planRecord({ approvalId: 'other-approver', approver: 'mallory' }), planMac(planRecord({ approvalId: 'other-approver' }))),
  ];
  const ledger = readApprovalLedger(events, planCheck);
  assert.deepEqual(ledger.planApprovals, [good]);
  assert.deepEqual(ledger.forgedPlans.map((f) => [f.seq, f.claims]), [[2, 'unsigned'], [3, 'swapped-digest'], [4, 'other-revision'], [5, 'other-approver']]);
});

test('N12: an old-format plan.approved record (no mapDigest) is never believed, signed or not', () => {
  seq = 0;
  const legacy = ev('plan.approved', { revision: 1, approver: 'richard', approvalId: 'old', at: 't0', approvalMac: 'ok:anything' });
  const ledger = readApprovalLedger([legacy], () => true);
  assert.deepEqual(ledger.planApprovals, []);
  assert.equal(ledger.forgedPlans.length, 1);
});

test('N12: a record with every field but the content digest is never believed either, whatever the check says', () => {
  seq = 0;
  const { mapDigest: _digest, ...noDigest } = planRecord();
  const ledger = readApprovalLedger([ev('plan.approved', { ...noDigest, approvalMac: 'ok:anything' })], () => true);
  assert.deepEqual(ledger.planApprovals, []);
});

test('N12: without a signature check complete plan records are returned as written (library callers that trust their events); incomplete ones never are', () => {
  seq = 0;
  const ledger = readApprovalLedger([planEvent(planRecord(), null), ev('plan.approved', { revision: 1 })]);
  assert.equal(ledger.planApprovals.length, 1);
});

test('N12: plan records never leak into approvals or settle waiting items', () => {
  seq = 0;
  const ledger = readApprovalLedger([planEvent(planRecord())], planCheck);
  assert.deepEqual(ledger.approvals, []);
  assert.deepEqual(ledger.forged, []);
});

// ---- N10: the key must be one arcfactory init recorded ----------------------------------------------------------------
import { signatureCheckFor } from '../../src/policy/index.ts';

const FP = 'a1b2c3d4e5f60718';
const keyedPlan: PlanApprovalRecord = { projectId: 'p', revision: 1, approver: 'richard', approvalId: 'pa1', at: 't0', mapDigest: 'd'.repeat(64) };
/** A verifier that accepts exactly the MAC `ok` over anything, with a stated key fingerprint. */
const verifierWith = (fingerprint: string | null) => ({ fingerprint, verify: (_v: unknown, mac: unknown) => fingerprint !== null && mac === 'ok' });
const created = (fingerprint: string, over: Partial<RunEvent> = {}) => ev('key.created', { fingerprint, createdBy: 'arcfactory', createdAt: '2026-12-06T10:00:00.000Z' }, { runId: 'project-key', ...over });
const signedEvents = () => [
  ev('approval.granted', { id: 'w1', approvalId: 'a1', approval: approval('a1'), approvalMac: 'ok' }),
  ev('plan.approved', { ...keyedPlan, approvalMac: 'ok' }),
];

test('N10: a signed approval and a signed plan approval count when the key fingerprint equals a key.created record', () => {
  seq = 0;
  const events = [created(FP), ...signedEvents()];
  const ledger = readApprovalLedger(events, signatureCheckFor(verifierWith(FP)));
  assert.equal(ledger.approvals.length, 1);
  assert.equal(ledger.planApprovals.length, 1);
  assert.equal(ledger.keyProblem, null);
  assert.deepEqual(ledger.keyTrust, { state: 'recorded', fingerprint: FP, createdAt: '2026-12-06T10:00:00.000Z' });
});

test('N10: a key with no creation record makes every signed approval unverifiable, with the precise reason', () => {
  seq = 0;
  const events = signedEvents();
  const ledger = readApprovalLedger(events, signatureCheckFor(verifierWith(FP)));
  assert.deepEqual(ledger.approvals, []);
  assert.deepEqual(ledger.planApprovals, []);
  assert.deepEqual(ledger.forged.map((f) => f.reason), ['key_unrecorded']);
  assert.equal(ledger.forgedPlans.length, 1);
  assert.match(ledger.keyProblem ?? '', /the approval key was not created by arcfactory init, or was replaced/);
  assert.equal(ledger.settles(events[0]!), false, 'such an approval settles nothing');
  assert.equal(ledger.isAuthentic(approval('a1')), false);
});

test('N10: a key whose fingerprint differs from every creation record is refused as replaced, even though its signatures verify', () => {
  seq = 0;
  const events = [created('0000000000000000'), ...signedEvents()];
  const ledger = readApprovalLedger(events, signatureCheckFor(verifierWith(FP)));
  assert.deepEqual(ledger.approvals, []);
  assert.deepEqual(ledger.planApprovals, []);
  assert.equal(ledger.keyTrust?.state, 'replaced');
  assert.match(ledger.keyProblem ?? '', /was not created by arcfactory init, or was replaced/);
});

test('N10: a creation record that does not say arcfactory made it, or is malformed, does not count', () => {
  seq = 0;
  for (const data of [{ fingerprint: FP, createdBy: 'someone' }, { fingerprint: FP }, { fingerprint: 'zz' }, { createdBy: 'arcfactory' }]) {
    const events = [ev('key.created', data), ...signedEvents()];
    assert.equal(readApprovalLedger(events, signatureCheckFor(verifierWith(FP))).approvals.length, 0, JSON.stringify(data));
  }
});

test('N10: with no key at all there is no key problem to report and nothing verifies', () => {
  seq = 0;
  const ledger = readApprovalLedger(signedEvents(), signatureCheckFor(verifierWith(null)));
  assert.equal(ledger.approvals.length, 0);
  assert.equal(ledger.keyProblem, null);
});

test('a plain signature check (library callers) carries no key requirement', () => {
  seq = 0;
  const ledger = readApprovalLedger(signedEvents().slice(0, 1), (a, mac) => mac === 'ok' && a.id === 'a1');
  assert.equal(ledger.approvals.length, 1);
  assert.equal(ledger.keyTrust, null);
  assert.equal(ledger.keyProblem, null);
});
