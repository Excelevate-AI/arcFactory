import type { Approval, Iso, Mode, Sha } from '../domain/types.ts';
import { isHumanOnlyAction, makeApprovalRequest, verifyApproval } from './approval.ts';
import type { ActionRequest, ApprovalRequest } from './approval.ts';

export interface DecisionContext {
  mode: Mode;
  approvals: Approval[];
  now: Iso;
  runId: string;
  candidateHead?: Sha;
  planRevision?: number;
  policyDefaults: { allowPush: boolean; allowDraftPr: boolean };
  /** See ApprovalContext.isAuthentic: forged approvals read from the run log never match. */
  isAuthentic?: (approval: Approval) => boolean;
}

export interface Decision {
  decision: 'allow' | 'pause' | 'refuse';
  reason: string;
  approvalCandidate?: ApprovalRequest;
}

/** Routine, reversible and in the approved slice: no approval needed in either mode. */
const ROUTINE_ACTIONS: readonly string[] = ['write_in_worktree', 'run_configured_check', 'read_repo', 'record_event'];
/** Never performed by V1, even with an approval on file (AF-027). */
const NEVER_PERFORMED: readonly string[] = ['merge', 'deploy', 'production_exposure'];

export const HUMAN_REQUIRED_REASON = 'human action required: arcFactory never performs this';

/**
 * The permission ceiling. `ctx.mode` deliberately changes nothing about the outcome (guided and
 * autonomous share one ceiling); it only words the pause so an unattended run knows to queue it.
 */
export function decideAction(request: ActionRequest, ctx: DecisionContext): Decision {
  const matched = ctx.approvals.some((a) => verifyApproval(a, request, ctx).ok);
  const pause = (why: string): Decision => ({
    decision: 'pause',
    reason: ctx.mode === 'autonomous'
      ? `${why}; waiting for the owner: queue this decision and continue independent safe work`
      : `${why}; waiting for the owner`,
    approvalCandidate: makeApprovalRequest(request, ctx),
  });

  if (isHumanOnlyAction(request.action)) {
    if (!matched) return { decision: 'refuse', reason: `${request.action} is a human-only action and no exact human approval exists` };
    if (NEVER_PERFORMED.includes(request.action)) return { decision: 'pause', reason: HUMAN_REQUIRED_REASON };
    return { decision: 'allow', reason: `${request.action} has an exact, unexpired human approval for this run` };
  }

  if (ROUTINE_ACTIONS.includes(request.action)) {
    return { decision: 'allow', reason: `${request.action} is routine, reversible and within the approved slice` };
  }

  if (request.action === 'push' && !ctx.policyDefaults.allowPush) {
    return { decision: 'refuse', reason: 'project policy does not allow push (allowPush is false)' };
  }
  if (request.action === 'open_draft_pr' && !ctx.policyDefaults.allowDraftPr) {
    return { decision: 'refuse', reason: 'project policy does not allow draft PRs (allowDraftPr is false)' };
  }

  if (matched) return { decision: 'allow', reason: `${request.action} has an exact, unexpired approval for this run` };
  return pause(`${request.action} on ${request.target} is outside the approved scope and has no exact approval`);
}
