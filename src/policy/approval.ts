import { HUMAN_ONLY_ACTIONS } from '../domain/types.ts';
import type { Approval, Iso, Sha } from '../domain/types.ts';
import { ok, fail } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

/** What the controller wants to do. Bound exactly by an approval (AF-026). */
export interface ActionRequest {
  action: string;
  target: string;
  scope: string;
  candidateHead?: Sha;
  planRevision?: number;
}

/** The slice of run context needed to judge an approval. */
export interface ApprovalContext {
  now: Iso;
  runId: string;
  candidateHead?: Sha;
  planRevision?: number;
}

/** The exact thing shown to the owner for a decision. */
export interface ApprovalRequest {
  action: string;
  target: string;
  scope: string;
  candidateHead?: Sha;
  planRevision?: number;
  runId: string;
  humanOnly: boolean;
  summary: string;
}

const NOT_HUMAN = new Set(['planner', 'explorer', 'maker', 'checker', 'arcfactory', 'controller', 'model', 'agent', 'system', 'claude']);

export function isHumanOnlyAction(action: string): boolean {
  return (HUMAN_ONLY_ACTIONS as readonly string[]).includes(action);
}

/** The request as bound: its own candidate/plan revision, else the run's current ones. */
export function bind(request: ActionRequest, ctx: Pick<ApprovalContext, 'candidateHead' | 'planRevision'>) {
  return {
    candidateHead: request.candidateHead ?? ctx.candidateHead,
    planRevision: request.planRevision ?? ctx.planRevision,
  };
}

export function verifyApproval(approval: Approval, request: ActionRequest, ctx: ApprovalContext): Result<true> {
  const errors: string[] = [];
  const bound = bind(request, ctx);
  if (!approval.approver.trim() || NOT_HUMAN.has(approval.approver.trim().toLowerCase())) {
    errors.push('approval has no named human approver');
  }
  if (approval.action !== request.action) errors.push(`action differs: approved ${approval.action}, requested ${request.action}`);
  if (approval.target !== request.target) errors.push(`target differs: approved ${approval.target}, requested ${request.target}`);
  if (approval.scope !== request.scope) errors.push(`scope differs: approved ${approval.scope}, requested ${request.scope}`);
  if (approval.candidateHead !== bound.candidateHead) {
    errors.push(`candidateHead differs: approved ${approval.candidateHead ?? 'none'}, requested ${bound.candidateHead ?? 'none'}`);
  }
  if (approval.planRevision !== bound.planRevision) {
    errors.push(`planRevision differs: approved ${approval.planRevision ?? 'none'}, requested ${bound.planRevision ?? 'none'}`);
  }
  if (approval.runId !== ctx.runId) errors.push(`run differs: approved for ${approval.runId}, current ${ctx.runId}`);

  const now = Date.parse(ctx.now);
  const granted = Date.parse(approval.grantedAt);
  const expires = Date.parse(approval.expiresAt);
  if (Number.isNaN(now)) errors.push('current time is not a valid timestamp');
  if (Number.isNaN(granted)) errors.push('grantedAt is not a valid timestamp');
  if (Number.isNaN(expires)) errors.push('expiresAt is not a valid timestamp');
  if (!Number.isNaN(now) && !Number.isNaN(granted) && granted > now) errors.push('approval is not yet granted (grantedAt is in the future)');
  if (!Number.isNaN(now) && !Number.isNaN(expires) && expires <= now) errors.push('approval expired');

  return errors.length === 0 ? ok(true as const) : fail(...errors);
}

export function makeApprovalRequest(
  request: ActionRequest,
  ctx: { runId: string; candidateHead?: Sha; planRevision?: number },
): ApprovalRequest {
  const { candidateHead, planRevision } = bind(request, ctx);
  const humanOnly = isHumanOnlyAction(request.action);
  const parts = [`Approve ${request.action} on ${request.target}`, `scope ${request.scope}`];
  if (candidateHead) parts.push(`candidate ${candidateHead}`);
  if (planRevision !== undefined) parts.push(`plan revision ${planRevision}`);
  parts.push(`run ${ctx.runId}`);
  const out: ApprovalRequest = {
    action: request.action, target: request.target, scope: request.scope,
    runId: ctx.runId, humanOnly, summary: `${parts.join(', ')}. Expires with this run.`,
  };
  if (candidateHead) out.candidateHead = candidateHead;
  if (planRevision !== undefined) out.planRevision = planRevision;
  return out;
}
