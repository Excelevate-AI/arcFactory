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
  /**
   * Whether the approval carries a valid signature (see store/approvalKey.ts). When supplied and false, the approval is
   * treated as absent with the reason `bad_signature`. Approvals handed in by trusted code (not read from the run log)
   * may omit it.
   */
  isAuthentic?: (approval: Approval) => boolean;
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

/**
 * Whole-word tokens that mark a name as an agent or tool, not a named human. Matched per token after case-folding and
 * splitting on anything that is not a letter or digit (and on camelCase), never as a substring, so "Botha Mkhize" and
 * "Richard Abishai" pass while "Claude Code", "maker-1", "GPT-5" and "arcfactory-bot" do not. This is a guard against
 * mistakes and lazy prompt-driven agents; `--as` is still an assertion by whoever types it, not an identity check.
 */
const NOT_HUMAN_TOKENS: ReadonlySet<string> = new Set([
  'claude', 'gpt', 'gemini', 'llama', 'model', 'agent', 'assistant', 'bot', 'maker', 'checker', 'controller', 'planner', 'system',
  'arcfactory', 'ai', 'llm', 'copilot', 'codex', 'explorer',
]);

/** Tokens of a name, both as typed ("arcFactory" is one token) and with camelCase split ("ClaudeCode" is two). */
export function approverTokens(name: string): string[] {
  const split = (t: string) => t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x !== '');
  return [...new Set([...split(name), ...split(name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'))])];
}

/** True when `name` is empty or contains an agent/tool token: it cannot be the named human an approval needs. */
export function isNonHumanApprover(name: string): boolean {
  const tokens = approverTokens(name);
  return tokens.length === 0 || tokens.some((t) => NOT_HUMAN_TOKENS.has(t));
}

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
  if (isNonHumanApprover(approval.approver)) {
    errors.push('approval has no named human approver');
  }
  if (ctx.isAuthentic && !ctx.isAuthentic(approval)) errors.push('approval is not signed by this machine (bad_signature)');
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
