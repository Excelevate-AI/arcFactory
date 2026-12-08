import { repoFingerprint, verifyCandidate } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { PristineView } from './pristine.ts';
import type { Candidate, CheckerResult } from '../domain/types.ts';
import { guardReviewDigest } from '../checks/index.ts';
import { briefGuardReview, checkGuardReview } from './review.ts';
import { callRole } from './invoke.ts';
import { buildRolePack } from './pack.ts';
import { throwIfAborted } from './cancel.ts';
import { boundary, emit, stop } from './state.ts';
import type { RunState } from './state.ts';

/** Read-only: a checker can look at the candidate but has no tool that edits it (AF-014). */
export const CHECKER_TOOLS = ['Read', 'Grep', 'Glob'];

const expectedGuardDigest = (st: RunState): string => guardReviewDigest(st.guard);

export type CheckerAttempt = { ok: true; result: CheckerResult } | { ok: false };

/**
 * AF-018: an independent review of the exact candidate. The bridge result has no verdict field, so the
 * controller derives one: `blocked` stays blocked, `fail` or any blocker/major finding is a fail, else pass.
 * The checker's brief holds the approved requirement and the candidate only, never maker context.
 */
export async function checkerAttempt(st: RunState, attempt: number, ws: Workspace, view: PristineView, candidate: Candidate): Promise<CheckerAttempt> {
  const frozen = st.frozen!;
  // The checker reads the committed candidate, not the maker's worktree (D1).
  const viewDir = await view.ensure();
  if (viewDir === null) return { ok: false };
  const built = buildRolePack(st, 'checker', { attempt, candidate });
  if (!built.ok) { stop(st, 'pack_budget_too_small', [built.reason]); return { ok: false }; }
  const fingerprint = await repoFingerprint(st.deps.repoRoot);
  // N7: for a flagged candidate the brief carries the real diffs and one synthetic canary hunk (brief file only; never the repository or the candidate).
  const review = st.guard.flagged ? await briefGuardReview(st, ws, candidate, attempt) : undefined;
  const called = await callRole(st, {
    role: 'checker', stage: 'review', attempt, inputRevision: candidate.head, allowedTools: CHECKER_TOOLS,
    allowedPaths: frozen.slice.allowedPaths, policy: { allowRepoLog: false, allowPush: false, allowPr: false },
    brief: {
      goal: frozen.brief.goal, definitionOfDone: frozen.brief.definitionOfDone, acceptance: frozen.acceptance,
      candidate: { base: candidate.base, head: candidate.head, changedPaths: candidate.changedPaths },
      workspaceDir: viewDir, readOnly: true,
      // D7/N7: a flagged candidate counts as reviewed only when the checker acknowledges the flags AND quotes the changed lines of every
      // flagged path AND reports the canary. The digest alone is an acknowledgement, not evidence of review.
      ...(review ? { guardFlags: review.guardFlags } : {}),
    },
    pack: built.pack,
    watch: [st.deps.repoRoot, viewDir],
  });
  throwIfAborted(st, 'the checker was finishing');
  if ((await repoFingerprint(st.deps.repoRoot)) !== fingerprint) {
    // A read-only role that rewrote the base repository (a tracked file, a branch, a stash) invalidates the run, whatever it reported (D11).
    emit(st, 'candidate.invalidated', { head: candidate.head, reason: 'checker_changed_base_repository' }, { attempt });
    emit(st, 'checker.result', { verdict: 'blocked', rejected: true, candidateHead: candidate.head, ...(called.ok ? { contextId: called.result.contextId } : {}) }, { attempt });
    stop(st, 'blocked', ['the checker changed the base repository outside the candidate, so the run is invalid']);
    return { ok: false };
  }
  const result = called.ok ? called.result : called.result;
  if (!called.ok && (called.violations || !result)) { stop(st, 'blocked', [called.reason]); return { ok: false }; }
  if (!result) { stop(st, 'blocked', ['checker returned no result']); return { ok: false }; }

  if (st.makerContextIds.includes(result.contextId)) {
    emit(st, 'checker.result', { verdict: 'blocked', contextId: result.contextId, rejected: true, candidateHead: candidate.head }, { attempt });
    stop(st, 'blocked', [`checker context ${result.contextId} was also used by the maker, so the review is not independent`]);
    return { ok: false };
  }
  if (!(await verifyCandidate(ws, candidate)) || !(await view.intact())) {
    emit(st, 'candidate.invalidated', { head: candidate.head, reason: 'checker_changed_candidate' }, { attempt });
    emit(st, 'checker.result', { verdict: 'blocked', contextId: result.contextId, rejected: true, candidateHead: candidate.head }, { attempt });
    stop(st, 'blocked', ['the checker changed the worktree or its head, so the candidate is invalidated']);
    return { ok: false };
  }

  const findings = result.findings ?? [];
  const blocking = findings.some((f) => f.severity === 'blocker' || f.severity === 'major');
  const verdict: CheckerResult['verdict'] = result.status === 'blocked' ? 'blocked' : result.status === 'fail' || blocking ? 'fail' : 'pass';
  // The diffs are recomputed here from the exact candidate (verifyCandidate above), never taken from the brief the checker was shown.
  const guardReview = review ? await checkGuardReview(st, ws, candidate, review.nonce, result) : undefined;
  const checkerResult: CheckerResult = {
    candidateHead: candidate.head, contextId: result.contextId, verdict, findings,
    ...(guardReview?.acknowledged ? { guardReviewDigest: expectedGuardDigest(st) } : {}),
    ...(guardReview ? { guardReview } : {}),
    ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
  };
  st.checkerResult = checkerResult;
  emit(st, 'checker.result', { ...checkerResult }, { attempt });
  await boundary(st, 'checker.result');
  return { ok: true, result: checkerResult };
}
