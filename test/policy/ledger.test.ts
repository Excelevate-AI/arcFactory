import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalSignedPayload, openWaiting, readApprovalLedger } from '../../src/policy/index.ts';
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
