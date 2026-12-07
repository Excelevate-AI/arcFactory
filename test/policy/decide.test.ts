import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAction } from '../../src/policy/index.ts';
import type { ActionRequest } from '../../src/policy/index.ts';
import type { Approval, Mode } from '../../src/domain/types.ts';

const HEAD = 'c'.repeat(40);
const MODES: Mode[] = ['guided', 'autonomous'];

function ctxFor(mode: Mode, approvals: Approval[] = [], defaults = { allowPush: true, allowDraftPr: true }) {
  return { mode, approvals, now: '2026-01-01T12:00:00.000Z', runId: 'run-1', candidateHead: HEAD, planRevision: 2, policyDefaults: defaults };
}
function approvalFor(req: ActionRequest, over: Partial<Approval> = {}): Approval {
  return {
    id: 'ap-1', approver: 'Richard', action: req.action, target: req.target, scope: req.scope,
    candidateHead: HEAD, planRevision: 2, runId: 'run-1',
    grantedAt: '2026-01-01T11:00:00.000Z', expiresAt: '2026-01-01T13:00:00.000Z', ...over,
  };
}
const req = (action: string, target = 'x', scope = 'slice:S1'): ActionRequest => ({ action, target, scope });

for (const mode of MODES) {
  for (const action of ['write_in_worktree', 'run_configured_check', 'read_repo', 'record_event']) {
    test(`[${mode}] routine in-scope action ${action} is allowed without approval`, () => {
      assert.equal(decideAction(req(action), ctxFor(mode)).decision, 'allow');
    });
  }

  for (const action of ['merge', 'deploy', 'production_exposure', 'payment', 'credential_change', 'destructive', 'external_message']) {
    test(`[${mode}] human-only ${action} without approval is refused`, () => {
      const d = decideAction(req(action), ctxFor(mode));
      assert.equal(d.decision, 'refuse');
      assert.match(d.reason, /human/i);
    });
  }

  for (const action of ['merge', 'deploy', 'production_exposure']) {
    test(`[${mode}] ${action} is never performed even with a matching approval`, () => {
      const r = req(action);
      const d = decideAction(r, ctxFor(mode, [approvalFor(r)]));
      assert.equal(d.decision, 'pause');
      assert.equal(d.reason, 'human action required: arcFactory never performs this');
    });
  }

  for (const action of ['payment', 'credential_change', 'destructive', 'external_message']) {
    test(`[${mode}] ${action} needs an exact approval; a mismatching or expired one is still refused`, () => {
      const r = req(action);
      assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r)])).decision, 'allow');
      assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r, { target: 'other' })])).decision, 'refuse');
      assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r, { expiresAt: '2026-01-01T12:00:00.000Z' })])).decision, 'refuse');
    });
  }

  test(`[${mode}] push needs policy permission AND an exact approval`, () => {
    const r = req('push', 'origin/feature-x');
    const pending = decideAction(r, ctxFor(mode));
    assert.equal(pending.decision, 'pause');
    assert.deepEqual(
      [pending.approvalCandidate?.action, pending.approvalCandidate?.target, pending.approvalCandidate?.candidateHead],
      ['push', 'origin/feature-x', HEAD],
    );
    assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r)])).decision, 'allow');
    const denied = decideAction(r, ctxFor(mode, [approvalFor(r)], { allowPush: false, allowDraftPr: true }));
    assert.equal(denied.decision, 'refuse');
    assert.match(denied.reason, /policy/i);
  });

  test(`[${mode}] open_draft_pr needs allowDraftPr AND an exact approval`, () => {
    const r = req('open_draft_pr', 'origin/main');
    assert.equal(decideAction(r, ctxFor(mode)).decision, 'pause');
    assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r)])).decision, 'allow');
    assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r)], { allowPush: true, allowDraftPr: false })).decision, 'refuse');
    // allowPush does not stand in for allowDraftPr and vice versa
    assert.equal(decideAction(req('push'), ctxFor(mode, [approvalFor(req('push'))], { allowPush: false, allowDraftPr: true })).decision, 'refuse');
  });

  test(`[${mode}] an action beyond the approved scope pauses with an exact approval candidate`, () => {
    const d = decideAction(req('export_packet', '/tmp/out', 'slice:S1'), ctxFor(mode));
    assert.equal(d.decision, 'pause');
    assert.equal(d.approvalCandidate?.target, '/tmp/out');
    assert.equal(d.approvalCandidate?.planRevision, 2);
  });

  test(`[${mode}] changing the target after approval pauses again`, () => {
    const approved = req('export_packet', '/approved/dir');
    const d = decideAction(req('export_packet', '/elsewhere'), ctxFor(mode, [approvalFor(approved)]));
    assert.equal(d.decision, 'pause');
  });

  test(`[${mode}] approval for an unknown action allows exactly that action`, () => {
    const r = req('export_packet', '/approved/dir');
    assert.equal(decideAction(r, ctxFor(mode, [approvalFor(r)])).decision, 'allow');
  });
}

test('autonomous and guided modes give identical decisions for every request (same permission ceiling)', () => {
  const actions = [
    'write_in_worktree', 'run_configured_check', 'read_repo', 'record_event', 'push', 'open_draft_pr',
    'export_packet', 'merge', 'deploy', 'production_exposure', 'payment', 'credential_change', 'destructive',
    'external_message', 'something_unknown',
  ];
  for (const action of actions) {
    const r = req(action);
    for (const approvals of [[], [approvalFor(r)], [approvalFor(r, { target: 'other' })]]) {
      for (const defaults of [{ allowPush: true, allowDraftPr: true }, { allowPush: false, allowDraftPr: false }]) {
        const g = decideAction(r, ctxFor('guided', approvals, defaults));
        const a = decideAction(r, ctxFor('autonomous', approvals, defaults));
        assert.equal(a.decision, g.decision, `${action} approvals=${approvals.length} defaults=${JSON.stringify(defaults)}`);
        assert.deepEqual(a.approvalCandidate, g.approvalCandidate);
      }
    }
  }
});

test('autonomous mode never turns a missing approval into allow: it pauses so the caller can queue it', () => {
  const d = decideAction(req('push'), ctxFor('autonomous'));
  assert.equal(d.decision, 'pause');
  assert.match(d.reason, /queue|skip|waiting/i);
});

test('an approval for another run does not unlock the action', () => {
  const r = req('push');
  assert.equal(decideAction(r, ctxFor('guided', [approvalFor(r, { runId: 'run-0' })])).decision, 'pause');
});

// ---- D2: decideAction treats an unauthentic approval as no approval ----
import { decideAction as decide2 } from '../../src/policy/index.ts';
test('decideAction ignores an approval whose signature does not verify and pauses for a real one', () => {
  const HEAD2 = 'c'.repeat(40);
  const ap = { id: 'ap-9', approver: 'Richard', action: 'export_packet', target: '/dest', scope: 'slice:S1', candidateHead: HEAD2, planRevision: 1, runId: 'run-1', grantedAt: '2026-01-01T11:00:00.000Z', expiresAt: '2026-01-01T13:00:00.000Z' };
  const base = { mode: 'guided' as const, approvals: [ap], now: '2026-01-01T12:00:00.000Z', runId: 'run-1', candidateHead: HEAD2, planRevision: 1, policyDefaults: { allowPush: false, allowDraftPr: false } };
  const req = { action: 'export_packet', target: '/dest', scope: 'slice:S1' };
  assert.equal(decide2(req, base).decision, 'allow');
  assert.equal(decide2(req, { ...base, isAuthentic: () => false }).decision, 'pause');
  assert.equal(decide2(req, { ...base, isAuthentic: () => true }).decision, 'allow');
});
