import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAction } from '../../src/policy/index.ts';
import type { Approval } from '../../src/domain/types.ts';

const HEAD = 'c'.repeat(40);
const NOW = '2026-12-06T10:00:00.000Z';

/** A genuine, unexpired, signed-looking human plan approval for this run, candidate and plan revision. */
const planApproval: Approval = {
  id: 'ap-plan', approver: 'richard', action: 'approve_plan', target: 'plan', scope: 'project', candidateHead: HEAD, planRevision: 2,
  runId: 'run-1', grantedAt: '2026-12-06T09:00:00.000Z', expiresAt: '2026-12-06T23:00:00.000Z',
};
const ctx = { mode: 'guided' as const, approvals: [planApproval], now: NOW, runId: 'run-1', candidateHead: HEAD, planRevision: 2, policyDefaults: { allowPush: true, allowDraftPr: true } };

test('AF-035: a valid plan approval alone never authorizes merge, deploy or production exposure (decideAction stays pause or refuse)', () => {
  for (const action of ['merge', 'deploy', 'production_exposure']) {
    for (const target of ['main', 'production', 'plan']) {
      const d = decideAction({ action, target, scope: 'project', candidateHead: HEAD, planRevision: 2 }, ctx);
      assert.notEqual(d.decision, 'allow', `${action} on ${target}`);
    }
  }
});

test('AF-035: even an exact human approval for merge or deploy only pauses: "human action required: arcFactory never performs this"', () => {
  for (const action of ['merge', 'deploy', 'production_exposure']) {
    const exact: Approval = { ...planApproval, id: `ap-${action}`, action, target: 'main', scope: 'slice:S1' };
    const d = decideAction({ action, target: 'main', scope: 'slice:S1', candidateHead: HEAD, planRevision: 2 }, { ...ctx, approvals: [planApproval, exact] });
    assert.equal(d.decision, 'pause', action);
    assert.match(d.reason, /human action required/);
  }
});
