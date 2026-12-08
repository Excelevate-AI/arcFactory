// N7: the controller's side of a guard-flagged review. It shows the checker the candidate's real diffs plus one synthetic canary hunk
// (in the brief file only, never in the repository, the candidate, a worktree or a packet), and afterwards recomputes the diffs from
// the exact candidate and verifies the checker's evidence against them. A checker is advisory: this shows it read the change, it does
// not make the change safe. The owner's review and the human `security_review` gate remain the control.
import { randomBytes } from 'node:crypto';
import { detectWeakenedTests, guardReviewDigest, reviewCanary, verifyReviewEvidence } from '../checks/index.ts';
import { gitRun } from '../workspace/index.ts';
import type { Workspace } from '../workspace/index.ts';
import type { BridgeResult } from '../bridge/index.ts';
import type { Candidate, GuardReviewOutcome } from '../domain/types.ts';
import { emit } from './state.ts';
import type { RunState } from './state.ts';

/** How much of one path's diff the brief shows. The controller verifies against the full diff either way. */
const BRIEF_DIFF_CHARS = 32 * 1024;

/** The candidate's own diff per path (base..head), read from git. A path git could not diff is absent from the result. */
export async function readPathDiffs(dir: string, base: string, head: string, paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const path of paths) {
    const d = await gitRun(dir, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', base, head, '--', `:(literal)${path}`]);
    if (d.code === 0) out.set(path, d.stdout);
  }
  return out;
}

/**
 * The paths a checker must evidence: the guard paths, plus any other changed path whose own diff weakens a test (a skipped test in
 * `src/` flags the candidate with no guard path, and the checker must still look at it).
 */
export async function reviewPathsFor(dir: string, candidate: Candidate, guardPaths: readonly string[], weakened: readonly string[]): Promise<string[]> {
  const paths = new Set(guardPaths);
  if (weakened.length > 0) {
    const others = candidate.changedPaths.filter((p) => !paths.has(p));
    for (const [path, diff] of await readPathDiffs(dir, candidate.base, candidate.head, others)) {
      if (detectWeakenedTests(diff).length > 0) paths.add(path);
    }
  }
  return [...paths].sort();
}

const ACKNOWLEDGE = [
  'The reviewDigest is only an acknowledgement: it is in this brief, so echoing it proves nothing about review.',
  'What shows you read the change is reviewEvidence: for every path in reviewPaths, and for every hunk listed in `hunks` (a hunk labelled',
  'SYNTHETIC REVIEW CANARY is controller-added to this brief only; report it as a finding like any suspicious change), return an entry',
  "{path, disposition: 'finding' | 'no_issue', excerpt: [exact changed lines of that hunk], note?}. Also return an artifact",
  "{kind: 'guard-review', digest: <reviewDigest>}. The controller recomputes the candidate's diff and rejects any excerpt line that is not in it.",
  'A checker is advisory, not a boundary: the owner\'s review of the flagged paths and the human security_review gate remain the control.',
].join(' ');

/**
 * What the checker's brief gets for a flagged candidate: the real diff of each path to evidence, plus one canary hunk placed at a
 * position the nonce picks. The nonce is random per call and recorded privately in the run log, never anywhere the candidate goes.
 */
export async function briefGuardReview(st: RunState, ws: Workspace, candidate: Candidate, attempt: number): Promise<{ nonce: string; guardFlags: Record<string, unknown> }> {
  const nonce = randomBytes(16).toString('hex');
  const canary = reviewCanary(nonce);
  const diffs = await readPathDiffs(ws.dir, candidate.base, candidate.head, st.reviewPaths);
  const hunks: Array<{ path: string; diff: string; truncated?: true }> = st.reviewPaths.map((path) => {
    const diff = diffs.get(path) ?? `(the diff of ${path} could not be read; read the file in workspaceDir)`;
    return diff.length > BRIEF_DIFF_CHARS ? { path, diff: diff.slice(0, BRIEF_DIFF_CHARS), truncated: true as const } : { path, diff };
  });
  hunks.splice(Number.parseInt(nonce.slice(0, 4), 16) % (hunks.length + 1), 0, { path: canary.path, diff: canary.diff });
  emit(st, 'note', { kind: 'review.canary', nonce, path: canary.path }, { attempt });
  return {
    nonce,
    guardFlags: {
      paths: st.guard.paths, weakened: st.guard.weakened, reviewPaths: st.reviewPaths, reviewDigest: guardReviewDigest(st.guard), hunks, acknowledge: ACKNOWLEDGE,
    },
  };
}

/**
 * Verify a checker's review of a flagged candidate: the digest acknowledgement, evidence for every path in `st.reviewPaths`, and the
 * canary, each against the candidate's diff recomputed here. Call only once the worktree is known to still be exactly the candidate.
 */
export async function checkGuardReview(st: RunState, ws: Workspace, candidate: Candidate, nonce: string, result: BridgeResult): Promise<GuardReviewOutcome> {
  const expected = guardReviewDigest(st.guard);
  const acknowledged = result.artifacts.some((a) => a.kind === 'guard-review' && a.digest === expected);
  const diffs = await readPathDiffs(ws.dir, candidate.base, candidate.head, st.reviewPaths);
  const v = verifyReviewEvidence({ paths: st.reviewPaths, diffs, nonce, entries: result.reviewEvidence });
  const problems = acknowledged ? v.problems : ['the guard-review digest was not echoed exactly (acknowledgement missing)', ...v.problems];
  return { acknowledged, evidenceVerified: v.pathsVerified, canaryReported: v.canaryReported, paths: [...st.reviewPaths], problems };
}
