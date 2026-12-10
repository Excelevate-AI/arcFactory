import { evaluateReadiness, sliceLabel } from '../readiness/index.ts';
import { guardReviewDigest } from '../checks/index.ts';
import { isApproved } from '../plan/index.ts';
import { headSha } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { Candidate } from '../domain/types.ts';
import { judgeBindingsFor } from './judgeCheck.ts';
import { openGatesFor } from './gates.ts';
import { emit } from './state.ts';
import type { RunState } from './state.ts';

/** The one place a label is decided: evaluateReadiness over the evidence on the current head. */
export async function judge(st: RunState, attempt: number, ws: Workspace, candidate: Candidate): Promise<void> {
  const { deps } = st;
  const currentHead = await headSha(ws.dir);
  const checkerRanHere = st.checkerResult !== null && st.checkerResult.candidateHead === candidate.head;
  // A flagged candidate counts as reviewed only when the checker acknowledged exactly these flags (D7) AND the controller verified its
  // evidence: a real excerpt for every flagged path and the canary reported (N7). Merely running, or echoing the digest, is not enough.
  const review = st.checkerResult?.guardReview;
  const guardReviewed = checkerRanHere && (!st.guard.flagged || (st.checkerResult?.guardReviewDigest === guardReviewDigest(st.guard)
    && review?.acknowledged === true && review.evidenceVerified && review.canaryReported));
  st.readiness = evaluateReadiness({
    slice: st.frozen!.slice, map: deps.map, policy: deps.policy, candidate, currentHead, receipts: st.receipts, judgeBindings: await judgeBindingsFor(st),
    checkerResult: st.checkerResult, makerContextIds: st.makerContextIds, guardFlagged: st.guard.flagged,
    // The signed approval is the only plan approval; the map's own block is display only (N12).
    planApproved: isApproved(deps.map, deps.planApprovals ?? []),
    guardReviewed, guardReviewProblems: checkerRanHere ? review?.problems ?? [] : [], scopeViolations: st.scopeViolations, openGates: openGatesFor(st, candidate), now: deps.clock.now().toISOString(),
  });
  st.label = sliceLabel(st.readiness, { candidate, currentHead, checkerResult: st.checkerResult, started: true });
  emit(st, 'slice.label', { label: st.label, reason: st.readiness.reasons.join('; '), reasons: st.readiness.reasons }, { attempt });
}
