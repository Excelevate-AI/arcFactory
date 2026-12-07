import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Approval } from '../../src/domain/types.ts';
import { runSlice } from '../../src/controller/index.ts';
import { projectStatus, renderStatus } from '../../src/status/index.ts';
import { baseMap, baseSlice, checkerPasses, makerWrites, makeProject, roles, T0 } from './harness.ts';

const FILES = { 'src/feature/done.txt': 'done\n', 'src/auth/session.txt': 'x\n' };
// auth/ raises a slice to Product, so admission needs an approved Product plan before the gate question even arises.
const authMap = () => baseMap({
  size: 'product', trustBoundaries: ['not_applicable: synthetic'], approval: { approvalId: 'plan-1', approver: 'richard', planRevision: 1, at: T0 },
  slices: [baseSlice({ allowedPaths: ['src/feature/', 'src/auth/'] })],
});
const fixed = () => roles({ maker: makerWrites(FILES, { deterministic: true }), checker: checkerPasses() });
const gateApproval = (head: string, runId: string, over: Partial<Approval> = {}): Approval => ({
  id: 'ap-gate', approver: 'richard', action: 'gate:security_review', target: 'slice:S1', scope: 'slice:S1', candidateHead: head,
  planRevision: 1, runId, grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z', ...over,
});

test('a slice touching auth/ stays open at gate security_review: never ready, named in readiness, the waiting approval and the five-line report', async () => {
  const r = fixed();
  const p = makeProject({ runner: r.runner, map: authMap(), mode: 'guided' });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.equal(out.stopReason, 'gate_open');
    assert.deepEqual(out.readiness.reasons, ['Policy gate is open: security_review.']);
    assert.deepEqual(out.waiting.map((w) => [w.kind, w.action, w.target, w.scope, w.candidateHead]), [['approval', 'gate:security_review', 'slice:S1', 'slice:S1', out.candidate!.head]]);
    assert.ok(out.fiveLineReport.some((l) => l.includes('security_review')), out.fiveLineReport.join('\n'));
    const events = p.store.read();
    assert.ok(events.ok);
    const status = projectStatus({ map: p.map, policy: p.policy, events: events.value, now: T0, readiness: out.readiness });
    assert.match(renderStatus(status), /security_review/);
    assert.match(status.next.action, /gate:security_review/);
  } finally { p.cleanup(); }
});

test('the exact gate approval on the exact candidate lets the same slice become ready; a near miss does not', async () => {
  const r = fixed();
  const p = makeProject({ runner: r.runner, map: authMap(), mode: 'guided' });
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;
    let n = 1;
    for (const [name, make] of [
      ['other gate', (id: string) => gateApproval(head, id, { action: 'gate:privacy_review' })],
      ['other candidate', (id: string) => gateApproval('0'.repeat(40), id)],
      ['expired', (id: string) => gateApproval(head, id, { expiresAt: '2026-12-06T09:59:00.000Z' })],
      ['not human', (id: string) => gateApproval(head, id, { approver: 'claude' })],
      ['other run', () => gateApproval(head, 'run-1')],
    ] as const) {
      const id = `run-${++n}`;
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: id, approvals: [make(id)] });
      assert.notEqual(out.label, 'ready_for_owner_review', name);
      assert.deepEqual(out.readiness.reasons, ['Policy gate is open: security_review.'], name);
    }
    const ok = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-9', approvals: [gateApproval(head, 'run-9')] });
    assert.equal(ok.candidate?.head, head);
    assert.equal(ok.label, 'ready_for_owner_review');
    assert.deepEqual(ok.waiting, []);
  } finally { p.cleanup(); }
});

test('a slice that touches no risk category has no gate to open', async () => {
  const r = roles({ maker: makerWrites({ 'src/feature/done.txt': 'done\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    assert.deepEqual(out.waiting, []);
  } finally { p.cleanup(); }
});
