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

export const checkerFinds = (finding: CheckerFinding = SIMULATED_FINDING): Step => (inv) =>
  ({ ...base(inv), status: 'fail', contextId: `checker-ctx-${inv.invocationId}`, findings: [finding] });

export const checkerPasses = (): Step => (inv) => ({ ...base(inv), contextId: `checker-ctx-${inv.invocationId}`, findings: [] });

/** Each role consumes its steps in order; an exhausted script throws, which the controller turns into `blocked`. */
export function demoRunner(spec: { makers: Step[]; checkers: Step[] }): RoleRunner {
  const queues: Record<string, Step[]> = { maker: [...spec.makers], checker: [...spec.checkers] };
  return scriptedRunner((inv: Invocation) => {
    const step = queues[inv.role]?.shift();
    if (!step) throw new Error(`no simulated ${inv.role} output scripted for invocation ${inv.invocationId}`);
    return step(inv);
  });
}
