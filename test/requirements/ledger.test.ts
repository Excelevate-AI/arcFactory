import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Approval, RunEvent } from '../../src/domain/types.ts';
import { planApprovalPayload, readApprovalLedger, requirementsApprovalPayload, signatureCheckFor } from '../../src/policy/index.ts';
import type { PlanApprovalRecord, RequirementsApprovalRecord } from '../../src/policy/index.ts';

let seq = 0;
const ev = (type: RunEvent['type'], data: Record<string, unknown>, over: Partial<RunEvent> = {}): RunEvent => ({ seq: ++seq, ts: 't', type, runId: 'requirements', data, ...over });
const rec = (over: Partial<RequirementsApprovalRecord> = {}): RequirementsApprovalRecord => ({ projectId: 'p1', approver: 'richard', approvalId: 'rq-1', at: 't0', requirementsDigest: 'd'.repeat(64), ...over });
const mac = (r: RequirementsApprovalRecord): string => `ok:${JSON.stringify(requirementsApprovalPayload(r))}`;
const check = (_a: Approval, m: unknown, signed?: unknown) => signed !== undefined && m === `ok:${JSON.stringify(signed)}`;
const event = (r: RequirementsApprovalRecord, m: unknown = mac(r)) => ev('requirements.approved', { ...r, approvalMac: m });

test('a requirements.approved record whose MAC covers every field is believed, with its event number; an edit to any field makes it absent', () => {
  seq = 0;
  const good = rec();
  const events = [
    event(good),
    event(rec({ approvalId: 'unsigned' }), null),
    event(rec({ approvalId: 'other-digest' }), mac(rec({ approvalId: 'other-digest', requirementsDigest: 'e'.repeat(64) }))),
    event(rec({ approvalId: 'other-project', projectId: 'p2' }), mac(rec({ approvalId: 'other-project' }))),
    event(rec({ approvalId: 'other-approver', approver: 'mallory' }), mac(rec({ approvalId: 'other-approver' }))),
    event(rec({ approvalId: 'other-time', at: 't9' }), mac(rec({ approvalId: 'other-time' }))),
  ];
  const ledger = readApprovalLedger(events, check);
  assert.deepEqual(ledger.requirementsApprovals, [{ ...good, seq: 1 }]);
  assert.deepEqual(ledger.forgedRequirements.map((f) => [f.seq, f.claims, f.reason]), [[2, 'unsigned', 'bad_signature'], [3, 'other-digest', 'bad_signature'], [4, 'other-project', 'bad_signature'], [5, 'other-approver', 'bad_signature'], [6, 'other-time', 'bad_signature']]);
});

test('a plan approval MAC can never be replayed as a requirements approval (the format tag is covered)', () => {
  seq = 0;
  const plan: PlanApprovalRecord = { projectId: 'p1', revision: 1, approver: 'richard', approvalId: 'pa', at: 't0', mapDigest: 'd'.repeat(64) };
  const asReq = { projectId: 'p1', approver: 'richard', approvalId: 'pa', at: 't0', requirementsDigest: 'd'.repeat(64) };
  const planMac = `ok:${JSON.stringify(planApprovalPayload(plan))}`;
  const ledger = readApprovalLedger([ev('requirements.approved', { ...asReq, approvalMac: planMac })], check);
  assert.deepEqual(ledger.requirementsApprovals, []);
  assert.equal(ledger.forgedRequirements.length, 1);
  const back = readApprovalLedger([ev('plan.approved', { ...plan, approvalMac: mac(rec({ approvalId: 'pa' })) })], check);
  assert.deepEqual(back.planApprovals, []);
});

test('an incomplete record is never believed, signed or not; without a check complete records are returned as written', () => {
  seq = 0;
  const { requirementsDigest: _d, ...noDigest } = rec();
  const l1 = readApprovalLedger([ev('requirements.approved', { ...noDigest, approvalMac: 'ok:x' })], () => true);
  assert.deepEqual(l1.requirementsApprovals, []);
  assert.equal(l1.forgedRequirements.length, 1);
  const l2 = readApprovalLedger([event(rec(), null), ev('requirements.approved', { approver: 'x' })]);
  assert.equal(l2.requirementsApprovals.length, 1);
  assert.equal(l2.forgedRequirements.length, 0);
});

test('requirements records never leak into plan approvals, approvals or waiting items', () => {
  seq = 0;
  const ledger = readApprovalLedger([event(rec())], check);
  assert.deepEqual([ledger.planApprovals, ledger.approvals, ledger.forged], [[], [], []]);
});

const FP = 'a1b2c3d4e5f60718';
const verifierWith = (fingerprint: string | null) => ({ fingerprint, verify: (_v: unknown, m: unknown) => fingerprint !== null && m === 'ok' });
const created = (fingerprint: string) => ev('key.created', { fingerprint, createdBy: 'arcfactory', createdAt: '2026-12-06T10:00:00.000Z' }, { runId: 'project-key' });

test('key trust: a recorded key honours the record; an unrecorded or replaced key refuses it, with key_unrecorded', () => {
  seq = 0;
  const signed = (): RunEvent => ev('requirements.approved', { ...rec(), approvalMac: 'ok' });
  const good = readApprovalLedger([created(FP), signed()], signatureCheckFor(verifierWith(FP)));
  assert.equal(good.requirementsApprovals.length, 1);
  assert.equal(good.keyProblem, null);
  seq = 0;
  const unrecorded = readApprovalLedger([signed()], signatureCheckFor(verifierWith(FP)));
  assert.deepEqual(unrecorded.requirementsApprovals, []);
  assert.deepEqual(unrecorded.forgedRequirements.map((f) => f.reason), ['key_unrecorded']);
  assert.match(unrecorded.keyProblem ?? '', /was not created by arcfactory init, or was replaced/);
  seq = 0;
  const replaced = readApprovalLedger([created('0000000000000000'), signed()], signatureCheckFor(verifierWith(FP)));
  assert.deepEqual(replaced.requirementsApprovals, []);
  assert.equal(replaced.keyTrust?.state, 'replaced');
});
