import { decideAction, verifyApproval } from '../policy/index.ts';
import type { ActionRequest, DecisionContext } from '../policy/index.ts';
import type { Candidate, Sha } from '../domain/types.ts';
import { emit, queueDecision } from './state.ts';
import type { RunState } from './state.ts';

export const scopeOf = (sliceId: string): string => `slice:${sliceId}`;
export const PR_TARGET = (sliceId: string): string => `branch:arcfactory/${sliceId}`;

/** One permission ceiling for both modes (AF-025/026): everything goes through decideAction. */
export function decisionContext(st: RunState, candidateHead?: Sha): DecisionContext {
  const { deps, input } = st;
  return {
    mode: deps.mode, approvals: input.approvals ?? [], now: deps.clock.now().toISOString(), runId: st.runId,
    ...(candidateHead ? { candidateHead } : {}), planRevision: deps.map.revision,
    policyDefaults: { allowPush: deps.policy.allowPush, allowDraftPr: deps.policy.allowDraftPr },
  };
}

/** May the maker push? Only when project policy allows it and an exact approval exists. Never a PR. */
export function makerMayPush(st: RunState): boolean {
  const request: ActionRequest = { action: 'push', target: PR_TARGET(st.input.sliceId), scope: scopeOf(st.input.sliceId), planRevision: st.deps.map.revision };
  return decideAction(request, decisionContext(st)).decision === 'allow';
}

/** External actions this run would offer after a candidate exists. Merge and deploy are never among them. */
export function plannedActions(st: RunState, candidate: Candidate): ActionRequest[] {
  const { policy } = st.deps;
  const base = { scope: scopeOf(candidate.sliceId), candidateHead: candidate.head, planRevision: st.deps.map.revision };
  const out: ActionRequest[] = [];
  if (policy.allowDraftPr) out.push({ action: 'open_draft_pr', target: PR_TARGET(candidate.sliceId), ...base });
  if (policy.exportDestinations.length > 0) out.push({ action: 'export_packet', target: policy.exportDestinations[0]!, ...base });
  return out;
}

/**
 * Decide every planned external action for this candidate. A pause is recorded as a waiting item.
 * Returns true when the run must stop here (guided mode); autonomous mode skips the action and carries on.
 */
export function gateActions(st: RunState, attempt: number, candidate: Candidate): boolean {
  st.waiting = st.waiting.filter((w) => w.kind !== 'approval'); // approvals for an earlier candidate no longer apply
  let paused = false;
  for (const request of plannedActions(st, candidate)) {
    const ctx = decisionContext(st, candidate.head);
    const d = decideAction(request, ctx);
    if (d.decision === 'allow') {
      const approval = ctx.approvals.find((a) => verifyApproval(a, request, ctx).ok);
      emit(st, 'approval.granted', { action: request.action, target: request.target, approvalId: approval?.id ?? null, candidateHead: candidate.head }, { attempt });
    } else if (d.decision === 'refuse') {
      emit(st, 'approval.refused', { action: request.action, target: request.target, reason: d.reason }, { attempt });
    } else {
      paused = true;
      const ask = d.approvalCandidate!;
      emit(st, 'approval.waiting', { action: request.action, target: request.target, candidateHead: candidate.head, mode: st.deps.mode, reason: d.reason }, { attempt });
      queueDecision(st, {
        kind: 'approval', action: ask.action, target: ask.target, scope: ask.scope, humanOnly: ask.humanOnly, summary: ask.summary,
        reason: d.reason, ...(ask.candidateHead ? { candidateHead: ask.candidateHead } : {}),
        ...(ask.planRevision !== undefined ? { planRevision: ask.planRevision } : {}),
      });
    }
  }
  return paused && st.deps.mode === 'guided';
}
