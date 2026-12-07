import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { resumeRun, inspectRun } from '../../src/recovery/index.ts';
import type { Approval } from '../../src/domain/types.ts';
import { checkerPasses, makeProject, makerWrites, roles, T0 } from '../controller/harness.ts';
import { gateMap } from '../adversarial/support.ts';

const FILES = { 'src/feature/done.txt': 'done\n', 'src/auth/session.txt': 'x\n' };
const make = () => {
  const r = roles({ maker: makerWrites(FILES, { deterministic: true }), checker: checkerPasses() });
  return { r, p: makeProject({ map: gateMap(), runner: r.runner }) };
};
const approval = (head: string, over: Partial<Approval> = {}): Approval => ({
  id: 'ap-1', approver: 'richard', action: 'gate:security_review', target: 'slice:S1', scope: 'slice:S1', candidateHead: head,
  planRevision: 1, runId: 'run-1', grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z', ...over,
});
const record = (p: ReturnType<typeof makeProject>, a: Approval, waitingId: string) =>
  p.store.append({ type: 'approval.granted', runId: 'run-1', sliceId: 'S1', data: { id: waitingId, approvalId: a.id, action: a.action, target: a.target, candidateHead: a.candidateHead, approval: a } });

test('a run that stopped at an open gate is resumable, not finished; resuming without an approval asks the same question once, runs no role again', async () => {
  const { r, p } = make();
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(first.stopReason, 'gate_open');
    const inspected = await inspectRun(p.deps());
    assert.equal(inspected.state, 'resumable');
    const again = await resumeRun(p.deps());
    assert.equal(again.state, 'resumed');
    assert.equal(again.outcome?.stopReason, 'gate_open');
    assert.equal(r.calls.maker.length, 1, 'the maker is not invoked again');
    assert.equal(r.calls.checker.length, 1, 'the checker is not invoked again');
    assert.equal(p.types('run-1').filter((t) => t === 'approval.waiting').length, 1, 'one waiting item, not two');
  } finally { p.cleanup(); }
});

test('resumeRun takes approvals: the exact one closes the gate on the same candidate; one for another head does not', async () => {
  const { p } = make();
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;
    const wrong = await resumeRun(p.deps(), { approvals: [approval('0'.repeat(40))] });
    assert.notEqual(wrong.outcome?.label, 'ready_for_owner_review');
    const right = await resumeRun(p.deps(), { approvals: [approval(head)] });
    assert.equal(right.outcome?.label, 'ready_for_owner_review', right.outcome?.readiness.reasons.join('; '));
    assert.equal(right.outcome?.candidate?.head, head);
    assert.equal((await resumeRun(p.deps())).state, 'already_finished');
  } finally { p.cleanup(); }
});

test('approvals read from the run log go through the ledger: a failed signature check leaves the gate open', async () => {
  const { p } = make();
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const waitingId = String(p.store.read().ok && (p.store.read() as { value: Array<{ type: string; data: Record<string, unknown> }> }).value.find((e) => e.type === 'approval.waiting')!.data['id']);
    record(p, approval(first.candidate!.head), waitingId);
    const forged = await resumeRun(p.deps(), { signatureCheck: () => false });
    assert.notEqual(forged.outcome?.label, 'ready_for_owner_review');
    const trusted = await resumeRun(p.deps());
    assert.equal(trusted.outcome?.label, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});

test('the controller rejects an approval its isAuthentic hook does not vouch for, inside verifyApproval', async () => {
  const { p } = make();
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const a = approval(first.candidate!.head);
    const out = await resumeRun(p.deps({ isAuthentic: () => false }), { approvals: [a], isAuthentic: () => false });
    assert.notEqual(out.outcome?.label, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});
