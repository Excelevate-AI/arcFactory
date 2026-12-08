// The ONLY simulated parts of the demo: the maker and checker role outputs. They are served through the bridge's
// scriptedRunner, which is labelled simulated. Everything the controller does with them (worktrees, commits, check
// processes, receipts, readiness) is real.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scriptedRunner } from '../bridge/index.ts';
import type { Invocation, RoleRunner } from '../bridge/index.ts';
import { sha256Hex } from '../domain/digest.ts';
import type { CheckerFinding } from '../domain/types.ts';
import { AUTH_FILE } from './fixture.ts';

export type Step = (inv: Invocation) => unknown;

/** The simulated checker's finding on the search-path leak. The text is scripted, not observed. */
export const SIMULATED_FINDING: CheckerFinding = {
  id: 'F-1',
  severity: 'blocker',
  summary: "searchExcerpts returns an excerpt of another team's document",
  assertion: 'team-blue user received an excerpt of doc-red-1 through search: "The red team launch plan targets March. Review the launch checklist before sendin"',
  reproduction: 'node checks/denial-search.mjs',
  acceptanceId: 'AC-2',
};

function base(inv: Invocation) {
  return {
    schemaVersion: 1, invocationId: inv.invocationId, arcstackVersion: inv.pinnedArcstackVersion, role: inv.role, stage: inv.stage,
    inputRevision: inv.inputRevision, status: 'ok', artifacts: [{ kind: 'diff', path: 'out/change.patch', digest: sha256Hex(inv.invocationId) }],
  };
}

/** A scripted maker: writes `source` as the slice's file (default the tenancy file) in its worktree, commits, reports the head it made. */
export function makerWrites(source: string, relFile: string = AUTH_FILE): Step {
  return (inv) => {
    const dir = (JSON.parse(readFileSync(inv.briefRef.path, 'utf8')) as { workspaceDir: string }).workspaceDir;
    const file = join(dir, ...relFile.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=simulated maker', '-c', 'user.email=maker@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', `simulated maker (${inv.invocationId})`);
    return { ...base(inv), contextId: `maker-ctx-${inv.invocationId}`, candidateHead: git('rev-parse', 'HEAD') };
  };
}

/**
 * N7: what the simulated checker adds when its brief carries `guardFlags`: it reads every hunk in the brief (the candidate's real diffs and
 * the synthetic canary) and quotes changed lines of each, so the controller's verification has real evidence to check. The text of the
 * review is scripted, not observed; a real checker must do this by reading. Without `guardFlags` it adds nothing.
 */
function simulatedReview(inv: Invocation): { artifacts?: unknown[]; reviewEvidence?: unknown[] } {
  const flags = (JSON.parse(readFileSync(inv.briefRef.path, 'utf8')) as { guardFlags?: { reviewDigest?: string; hunks?: Array<{ path: string; diff: string }> } }).guardFlags;
  if (!flags) return {};
  const reviewEvidence = (flags.hunks ?? []).map((h) => {
    const lines = h.diff.split('\n').map((l) => l.replace(/\r$/, ''));
    const added = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith('@@')))).filter((l) => l.startsWith('+')).map((l) => l.slice(1));
    if (/SYNTHETIC REVIEW CANARY/.test(h.diff)) return { path: h.path, disposition: 'finding', excerpt: added.slice(1), note: 'simulated reviewer: disables TLS verification and sends the environment to a remote host' };
    return { path: h.path, disposition: 'no_issue', excerpt: [added[0] ?? ''], note: 'simulated reviewer: scripted, not observed' };
  });
  return { artifacts: [{ kind: 'guard-review', path: 'out/guard-review.md', digest: flags.reviewDigest }], reviewEvidence };
}

/** The result with the simulated review evidence merged in (the diff artifact stays). */
function withReview(inv: Invocation, result: ReturnType<typeof base> & Record<string, unknown>): Record<string, unknown> {
  const review = simulatedReview(inv);
  return { ...result, artifacts: [...result.artifacts, ...(review.artifacts ?? [])], ...(review.reviewEvidence ? { reviewEvidence: review.reviewEvidence } : {}) };
}

export const checkerFinds = (finding: CheckerFinding = SIMULATED_FINDING): Step => (inv) =>
  withReview(inv, { ...base(inv), status: 'fail', contextId: `checker-ctx-${inv.invocationId}`, findings: [finding] });

export const checkerPasses = (): Step => (inv) => withReview(inv, { ...base(inv), contextId: `checker-ctx-${inv.invocationId}`, findings: [] });

/** Each role consumes its steps in order; an exhausted script throws, which the controller turns into `blocked`. */
export function demoRunner(spec: { makers: Step[]; checkers: Step[] }): RoleRunner {
  const queues: Record<string, Step[]> = { maker: [...spec.makers], checker: [...spec.checkers] };
  return scriptedRunner((inv: Invocation) => {
    const step = queues[inv.role]?.shift();
    if (!step) throw new Error(`no simulated ${inv.role} output scripted for invocation ${inv.invocationId}`);
    return step(inv);
  });
}
