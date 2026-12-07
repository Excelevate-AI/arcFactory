import { classifyRisk, decideAction, makeApprovalRequest, verifyApproval } from '../policy/index.ts';
import type { ActionRequest, DecisionContext } from '../policy/index.ts';
import type { Candidate, Sha } from '../domain/types.ts';
import { emit, queueDecision } from './state.ts';
import type { RunState } from './state.ts';

const nextId = (st: RunState): string => (st.deps.ids ?? { next: (k: string) => `${k}-${st.runId}` }).next('decision');

export const scopeOf = (sliceId: string): string => `slice:${sliceId}`;
export const PR_TARGET = (sliceId: string): string => `branch:arcfactory/${sliceId}`;

/** One permission ceiling for both modes (AF-025/026): everything goes through decideAction. */
export function decisionContext(st: RunState, candidateHead?: Sha): DecisionContext {
  const { deps, input } = st;
  return {
    mode: deps.mode, approvals: input.approvals ?? [], now: deps.clock.now().toISOString(), runId: st.runId,
    ...(candidateHead ? { candidateHead } : {}), planRevision: deps.map.revision,
    policyDefaults: { allowPush: deps.policy.allowPush, allowDraftPr: deps.policy.allowDraftPr },
    ...(deps.isAuthentic ? { isAuthentic: deps.isAuthentic } : {}),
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
      emit(st, 'approval.granted', { id: nextId(st), action: request.action, target: request.target, ...(approval ? { approvalId: approval.id } : {}), candidateHead: candidate.head }, { attempt });
    } else if (d.decision === 'refuse') {
      emit(st, 'approval.refused', { id: nextId(st), action: request.action, target: request.target, reason: d.reason }, { attempt });
    } else {
      paused = true;
      const ask = d.approvalCandidate!;
      queueDecision(st, {
        kind: 'approval', action: ask.action, target: ask.target, scope: ask.scope, humanOnly: ask.humanOnly, summary: ask.summary,
        reason: d.reason, ...(ask.candidateHead ? { candidateHead: ask.candidateHead } : {}),
        ...(ask.planRevision !== undefined ? { planRevision: ask.planRevision } : {}),
      });
    }
  }
  return paused && st.deps.mode === 'guided';
}

/** Gates that are about the plan or a job's evidence, not an approval of the candidate: other modules own them. */
const NOT_APPROVABLE_HERE = new Set(['product_plan_approval']);

export const gateAction = (gate: string): string => `gate:${gate}`;
const gateRequest = (st: RunState, gate: string, candidate: Candidate): ActionRequest => ({
  action: gateAction(gate), target: scopeOf(candidate.sliceId), scope: scopeOf(candidate.sliceId),
  candidateHead: candidate.head, planRevision: st.deps.map.revision,
});

/**
 * Policy gates the risk rules require for this slice and candidate (the slice's text and allowed paths, plus the paths
 * the candidate actually changed), minus those a human has approved for exactly this candidate. A gate stays open until
 * an `Approval` with action `gate:<name>` bound to this candidate, slice, run and plan revision exists and is valid.
 */
export function openGatesFor(st: RunState, candidate: Candidate): string[] {
  const slice = st.frozen?.slice ?? st.deps.map.slices.find((x) => x.id === candidate.sliceId);
  if (!slice) return [];
  const risk = classifyRisk({
    text: [slice.title, slice.goal].join('\n'), changedPaths: [...slice.allowedPaths, ...candidate.changedPaths], requestedSize: st.deps.map.size,
  });
  const ctx = decisionContext(st, candidate.head);
  return risk.requiredGates.filter((g) => !NOT_APPROVABLE_HERE.has(g))
    .filter((g) => !ctx.approvals.some((a) => verifyApproval(a, gateRequest(st, g, candidate), ctx).ok));
}

/** Ask the owner for each open gate: one waiting approval per gate, bound to this exact candidate. */
export function requestGateApprovals(st: RunState, gates: readonly string[], candidate: Candidate): void {
  st.waiting = st.waiting.filter((w) => !(w.kind === 'approval' && w.action.startsWith('gate:')));
  for (const gate of gates) {
    const ask = makeApprovalRequest(gateRequest(st, gate, candidate), { runId: st.runId, candidateHead: candidate.head, planRevision: st.deps.map.revision });
    queueDecision(st, {
      kind: 'approval', action: ask.action, target: ask.target, scope: ask.scope, humanOnly: ask.humanOnly, summary: ask.summary,
      reason: `policy gate ${gate} is open for this candidate`, candidateHead: candidate.head, planRevision: st.deps.map.revision,
    });
  }
}
