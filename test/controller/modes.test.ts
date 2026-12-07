import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Approval } from '../../src/domain/types.ts';
import { runSlice } from '../../src/controller/index.ts';
import type { DecisionItem } from '../../src/controller/index.ts';
import { basePolicy, checkerPasses, GOOD_FILES, makeProject, makerWrites, roles, T0 } from './harness.ts';

const PR_TARGET = 'branch:arcfactory/S1';
const prApproval = (head: string, runId: string, over: Partial<Approval> = {}): Approval => ({
  id: 'ap-1', approver: 'richard', action: 'open_draft_pr', target: PR_TARGET, scope: 'slice:S1', candidateHead: head,
  planRevision: 1, runId, grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z', ...over,
});
const draftPr = () => basePolicy({ allowDraftPr: true });
const fixed = () => roles({ maker: makerWrites(GOOD_FILES, { deterministic: true }), checker: checkerPasses() });

test('autonomous: a missing approval becomes a waiting item while the unrelated safe checks still complete (AF-025)', async () => {
  const r = fixed();
  const p = makeProject({ runner: r.runner, policy: draftPr(), mode: 'autonomous' });
  const queued: DecisionItem[] = [];
  try {
    const out = await runSlice(p.deps({ onDecisionQueued: (i) => queued.push(i) }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.waiting.length, 1);
    const w = out.waiting[0]!;
    assert.equal(w.kind, 'approval');
    assert.equal(w.action, 'open_draft_pr');
    assert.equal(w.target, PR_TARGET);
    assert.equal(w.scope, 'slice:S1');
    assert.equal(w.candidateHead, out.candidate?.head);
    assert.equal(w.humanOnly, false);
    assert.deepEqual(queued, [w]);
    // the safe work went on
    assert.equal(out.receipts[0]?.state, 'pass');
    assert.equal(out.label, 'ready_for_owner_review');
    const types = p.types('run-1');
    assert.ok(types.indexOf('approval.waiting') < types.indexOf('check.receipt'));
    assert.equal(types.filter((t) => t === 'approval.waiting').length, 1);
    assert.equal(types.includes('approval.granted'), false);
  } finally { p.cleanup(); }
});

test('guided: the same pause stops the run at that planned stop, after the evidence exists; the ceiling is the same as in autonomous', async () => {
  const r = fixed();
  const p = makeProject({ runner: r.runner, policy: draftPr(), mode: 'guided' });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'gate_open');
    // D4: guard, checks and the checker run first; only the planned owner stop (the draft PR) is paused.
    assert.equal(out.label, 'ready_for_owner_review');
    assert.deepEqual(out.waiting.map((w) => [w.action, w.target, w.scope]), [['open_draft_pr', PR_TARGET, 'slice:S1']]);
    assert.equal(out.receipts[0]?.state, 'pass');
    assert.equal(r.calls.checker.length, 1);
    assert.notEqual(out.candidate, null);
  } finally { p.cleanup(); }
});

test('an exact approval is honoured; one for another target or candidate is not, and the controller never grants one itself (AF-026)', async () => {
  const r = fixed();
  const p = makeProject({ runner: r.runner, policy: draftPr(), mode: 'autonomous' });
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;

    const exact = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-2', approvals: [prApproval(head, 'run-2')] });
    assert.equal(exact.candidate?.head, head);
    assert.deepEqual(exact.waiting, []);
    assert.ok(p.types('run-2').includes('approval.granted'));

    let n = 2;
    for (const [name, make] of [
      ['target', (id: string) => prApproval(head, id, { target: 'branch:other' })],
      ['candidate', (id: string) => prApproval('0'.repeat(40), id)],
      ['expired', (id: string) => prApproval(head, id, { expiresAt: '2026-12-06T09:59:00.000Z' })],
      ['not human', (id: string) => prApproval(head, id, { approver: 'claude' })],
      ['other run', () => prApproval(head, 'run-1')],
    ] as const) {
      const id = `run-${++n}`;
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: id, approvals: [make(id)] });
      assert.equal(out.waiting.length, 1, name);
      assert.equal(out.waiting[0]?.action, 'open_draft_pr', name);
    }
    assert.equal(p.types('run-1').includes('approval.granted'), false);
  } finally { p.cleanup(); }
});

test('without allowDraftPr no PR request is made at all', async () => {
  const r = fixed();
  const p = makeProject({ runner: r.runner, mode: 'autonomous' });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.deepEqual(out.waiting, []);
    assert.equal(out.label, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});

test('the maker may push only when policy allows it and an exact approval exists; a PR never', async () => {
  for (const [name, policy, approvals, expected] of [
    ['policy off', basePolicy(), true, false],
    ['no approval', basePolicy({ allowPush: true }), false, false],
    ['both', basePolicy({ allowPush: true }), true, true],
  ] as const) {
    const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner, policy });
    try {
      const approval: Approval = {
        id: 'ap-push', approver: 'richard', action: 'push', target: 'branch:arcfactory/S1', scope: 'slice:S1', planRevision: 1,
        runId: 'run-1', grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z',
      };
      await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1', approvals: approvals ? [approval] : [] });
      assert.deepEqual(r.calls.maker[0]?.policy, { allowRepoLog: false, allowPush: expected, allowPr: false }, name);
    } finally { p.cleanup(); }
  }
});
