import { evaluateReadiness, sliceLabel } from '../readiness/index.ts';
import { headSha } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { Candidate } from '../domain/types.ts';
import { openGatesFor } from './gates.ts';
import { emit } from './state.ts';
import type { RunState } from './state.ts';

/** The one place a label is decided: evaluateReadiness over the evidence on the current head. */
export async function judge(st: RunState, attempt: number, ws: Workspace, candidate: Candidate): Promise<void> {
  const { deps } = st;
  const currentHead = await headSha(ws.dir);
  const checkerRanHere = st.checkerResult !== null && st.checkerResult.candidateHead === candidate.head;
  st.readiness = evaluateReadiness({
    slice: st.frozen!.slice, map: deps.map, policy: deps.policy, candidate, currentHead, receipts: st.receipts,
    checkerResult: st.checkerResult, makerContextIds: st.makerContextIds, guardFlagged: st.guard.flagged,
    guardReviewed: checkerRanHere, scopeViolations: st.scopeViolations, openGates: openGatesFor(st, candidate), now: deps.clock.now().toISOString(),
  });
  st.label = sliceLabel(st.readiness, { candidate, currentHead, checkerResult: st.checkerResult, started: true });
  emit(st, 'slice.label', { label: st.label, reason: st.readiness.reasons.join('; '), reasons: st.readiness.reasons }, { attempt });
}
