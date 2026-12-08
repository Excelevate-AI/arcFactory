import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyApproval, makeApprovalRequest } from '../../src/policy/index.ts';
import type { Approval } from '../../src/domain/types.ts';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const ctx = { now: '2026-01-01T12:00:00.000Z', runId: 'run-1', candidateHead: HEAD, planRevision: 3 };
const request = { action: 'open_draft_pr', target: 'origin/feature-x', scope: 'slice:S1', candidateHead: HEAD, planRevision: 3 };
const approval: Approval = {
  id: 'ap-1', approver: 'Richard', action: 'open_draft_pr', target: 'origin/feature-x', scope: 'slice:S1',
  candidateHead: HEAD, planRevision: 3, runId: 'run-1',
  grantedAt: '2026-01-01T11:00:00.000Z', expiresAt: '2026-01-01T13:00:00.000Z',
};

test('an exactly matching, unexpired approval for this run verifies', () => {
  assert.deepEqual(verifyApproval(approval, request, ctx), { ok: true, value: true });
});

for (const [field, changed] of [
  ['action', { action: 'push' }],
  ['target', { target: 'origin/other-branch' }],
  ['scope', { scope: 'slice:S2' }],
  ['candidateHead', { candidateHead: OTHER_HEAD }],
  ['planRevision', { planRevision: 4 }],
] as const) {
  test(`changing the request ${field} after approval requires a new approval`, () => {
    const r = verifyApproval(approval, { ...request, ...changed }, ctx);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.errors.join(' '), new RegExp(field));
  });
}

test('an approval for a different run does not verify', () => {
  const r = verifyApproval(approval, request, { ...ctx, runId: 'run-2' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.errors.join(' '), /run/);
});

test('an approval bound to a candidate does not cover a request without one, nor the reverse', () => {
  assert.equal(verifyApproval(approval, { ...request, candidateHead: undefined }, { ...ctx, candidateHead: undefined }).ok, false);
  const { candidateHead: _c, ...unbound } = approval;
  assert.equal(verifyApproval(unbound, request, ctx).ok, false);
});

test('the candidate and plan revision default from the run context', () => {
  const { candidateHead: _c, planRevision: _p, ...bare } = request;
  assert.equal(verifyApproval(approval, bare, ctx).ok, true);
  assert.equal(verifyApproval(approval, bare, { ...ctx, candidateHead: OTHER_HEAD }).ok, false);
});

test('expiry is exclusive: an approval expiring exactly now is expired', () => {
  assert.equal(verifyApproval(approval, request, { ...ctx, now: '2026-01-01T13:00:00.000Z' }).ok, false);
  assert.equal(verifyApproval(approval, request, { ...ctx, now: '2026-01-01T12:59:59.999Z' }).ok, true);
});

test('an approval granted in the future does not verify', () => {
  const r = verifyApproval({ ...approval, grantedAt: '2026-01-01T12:00:00.001Z' }, request, ctx);
  assert.equal(r.ok, false);
});

test('unparseable timestamps and an unnamed or non-human approver do not verify', () => {
  assert.equal(verifyApproval({ ...approval, expiresAt: 'soon' }, request, ctx).ok, false);
  assert.equal(verifyApproval({ ...approval, grantedAt: '' }, request, ctx).ok, false);
  assert.equal(verifyApproval({ ...approval, approver: '  ' }, request, ctx).ok, false);
  for (const who of ['maker', 'Checker', 'arcfactory', 'controller', 'model', 'system']) {
    assert.equal(verifyApproval({ ...approval, approver: who }, request, ctx).ok, false, who);
  }
});

test('makeApprovalRequest shows the owner the exact action, target, scope, candidate, plan revision and run', () => {
  const r = makeApprovalRequest(request, ctx);
  assert.equal(r.action, 'open_draft_pr');
  assert.equal(r.target, 'origin/feature-x');
  assert.equal(r.scope, 'slice:S1');
  assert.equal(r.candidateHead, HEAD);
  assert.equal(r.planRevision, 3);
  assert.equal(r.runId, 'run-1');
  assert.equal(r.humanOnly, false);
  for (const part of ['open_draft_pr', 'origin/feature-x', 'slice:S1', HEAD, 'run-1']) assert.ok(r.summary.includes(part), part);
});

test('makeApprovalRequest marks human-only actions', () => {
  assert.equal(makeApprovalRequest({ ...request, action: 'merge' }, ctx).humanOnly, true);
});

// ---- D12: agent-like names are refused; human names are not (token match, not substring) ----
import { isNonHumanApprover } from '../../src/policy/index.ts';

for (const name of ['Claude Code', 'claude-code', 'maker-1', 'the checker', 'GPT-5', 'assistant', 'arcfactory-bot', 'ClaudeCode', 'Gemini_2', 'copilot', 'Codex CLI', 'my.llm', 'Planner', '  ', '---']) {
  test(`approver "${name}" is not a named human`, () => {
    assert.equal(isNonHumanApprover(name), true);
    const r = verifyApproval({ ...approval, approver: name }, request, ctx);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.errors.join(' '), /no named human approver/);
  });
}

for (const name of ['Richard Abishai', 'Botha Mkhize', 'Richard', 'Amy Modell', 'Sam Aiello', 'Agnes Makerere', 'Lara Systemer', 'Priya N.']) {
  test(`approver "${name}" is a plausible human and passes`, () => {
    assert.equal(isNonHumanApprover(name), false);
    assert.equal(verifyApproval({ ...approval, approver: name }, request, ctx).ok, true);
  });
}

// ---- D2: signature hook ----
test('an approval whose signature does not check is treated as absent with reason bad_signature', () => {
  const bad = verifyApproval(approval, request, { ...ctx, isAuthentic: () => false });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.errors.join(' '), /bad_signature/);
  assert.equal(verifyApproval(approval, request, { ...ctx, isAuthentic: (a) => a.id === 'ap-1' }).ok, true);
});
