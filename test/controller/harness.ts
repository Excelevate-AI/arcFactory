// Test harness for the controller. Real temp git repo, real temp state dir, real check processes.
// The ONLY fakes: the RoleRunner (bridge scriptedRunner, labelled simulated) and a CI-provider stub.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scriptedRunner } from '../../src/bridge/index.ts';
import type { Invocation, RoleRunner } from '../../src/bridge/index.ts';
import type { CheckDefinition, Clock, ProjectMap, ProjectPolicy, Slice } from '../../src/domain/types.ts';
import { openRunStore } from '../../src/store/index.ts';
import type { RunStore } from '../../src/store/index.ts';
import type { ControllerDeps } from '../../src/controller/index.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { execFileSync } from 'node:child_process';
import { git, makeRepo } from '../workspace/helpers.ts';
import type { TestRepo } from '../workspace/helpers.ts';
import { nodeCheck } from '../checks/helpers.ts';
import { resultFor } from '../bridge/fixtures.ts';
import { rmRetry } from '../rm-retry.ts';
import { approvalRecordFor } from '../../src/plan/index.ts';
import type { BoundaryEvidence } from '../../src/boundary/enforce.ts';

export const PINNED = 'arcstack-1.4.0';
export const T0 = '2026-12-06T10:00:00.000Z';

/**
 * Stands in for `arcfactory boundary-check` + the CLI's evidence lookup, the way `planApprovals` stands in for `plan approve`: a verified
 * (simulated-double) receipt, so a test that is not about the boundary is not refused by it. A test about the boundary passes
 * `boundary: undefined` (the programmatic caller that supplies nothing) or a `{ verified: false, ... }` value.
 */
export const MET_BOUNDARY: Extract<BoundaryEvidence, { verified: true }> = {
  verified: true, receiptId: 'br-0000000000', seq: 1, runnerDigest: 'a'.repeat(64), checkedAt: T0, validUntil: '2026-12-13T10:00:00.000Z', simulated: true,
};

export interface TestClock extends Clock { advance(ms: number): void }

export function testClock(): TestClock {
  let t = Date.parse(T0);
  return { now: () => new Date(t), advance: (ms) => { t += ms; } };
}

/** `unit` passes only when src/feature/done.txt says "done" in the worktree the check runs in. */
export const UNIT_SCRIPT = "const s=require('fs').readFileSync('src/feature/done.txt','utf8').trim(); if(s!=='done'){console.error('expected done, got '+s);process.exit(1)}";

export function baseSlice(over: Partial<Slice> = {}): Slice {
  return {
    id: 'S1', title: 'Feature file', goal: 'Create the feature marker file', dependsOn: [], acceptanceIds: ['AC-1'],
    allowedPaths: ['src/feature/', 'test/feature/'], allowedData: [], checkIds: ['unit'], owner: 'richard', ...over,
  };
}

export function baseMap(over: Partial<ProjectMap> = {}): ProjectMap {
  return {
    projectId: 'proj-ctl', revision: 1, job: 'build', size: 'feature', outcome: 'The feature marker file exists and says done.',
    constraints: [], trustBoundaries: [],
    acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: ['unit'] }],
    slices: [baseSlice()], approval: null, ...over,
  };
}

export function basePolicy(over: Partial<ProjectPolicy> = {}): ProjectPolicy {
  return {
    projectId: 'proj-ctl', arcstackVersion: PINNED, checks: [nodeCheck('unit', UNIT_SCRIPT)], maxAttempts: 3,
    maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000, allowPush: false, allowDraftPr: false,
    exportDestinations: [], includeInPacket: [], ...over,
  };
}

export interface Project {
  repo: TestRepo;
  stateDir: string;
  clock: TestClock;
  map: ProjectMap;
  policy: ProjectPolicy;
  store: RunStore;
  deps(over?: Partial<ControllerDeps>): ControllerDeps;
  /** Everything the controller appended for a run, as `type` strings. */
  types(runId: string): string[];
  cleanup(): void;
}

export function makeProject(over: { map?: ProjectMap; policy?: ProjectPolicy; runner?: RoleRunner; mode?: ControllerDeps['mode']; files?: Record<string, string>; objectFormat?: 'sha1' | 'sha256' } = {}): Project {
  const repo = makeRepo({ 'README.md': 'hello\n', 'src/a.ts': 'export const a = 1;\n', ...over.files }, over.objectFormat ? { objectFormat: over.objectFormat } : {});
  const stateDir = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-state-'))), 'state');
  const clock = testClock();
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join(';'));
  const store = opened.value;
  const map = over.map ?? baseMap();
  const policy = over.policy ?? basePolicy();
  const runner = over.runner ?? scriptedRunner(() => { throw new Error('no runner scripted'); });
  const ids = makeIdSource('t');
  return {
    repo, stateDir, clock, map, policy, store,
    // Stands in for `plan approve` (N12): a map that carries an approval block also gets the signed record the real command writes
    // beside it. A test about the hand-written case passes `planApprovals: []` to say "the block alone".
    deps: (o = {}) => ({
      repoRoot: repo.root, stateDir, store, policy, map, runner, clock, mode: over.mode ?? 'guided', ids,
      planApprovals: map.approval ? [approvalRecordFor(map, map.approval)] : [], boundary: MET_BOUNDARY, ...o,
    }),
    types: (runId) => { const r = store.readRun(runId); if (!r.ok) throw new Error(r.errors.join(';')); return r.value.map((e) => e.type); },
    cleanup: () => { repo.cleanup(); rmRetry(dirname(stateDir)); },
  };
}

/** What the controller wrote for the role: workspace dir, slice, repair findings, etc. */
export function briefOf(inv: Invocation): Record<string, any> {
  return JSON.parse(readFileSync(inv.briefRef.path, 'utf8')) as Record<string, any>;
}

export function writeIn(dir: string, rel: string, content: string): void {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

export type Step = (inv: Invocation) => unknown;

/** A maker that writes files in its worktree, commits them, and reports the head it made. */
export function makerWrites(files: Record<string, string>, over: { head?: string; contextId?: string; after?: (dir: string) => void; deterministic?: boolean } = {}): Step {
  return (inv) => {
    const dir = briefOf(inv)['workspaceDir'] as string;
    for (const [rel, content] of Object.entries(files)) writeIn(dir, rel, content);
    over.after?.(dir);
    git(dir, 'add', '-A');
    if (over.deterministic) {
      // Fixed identity, date and message: the same change on the same base yields the same commit, so a test can approve a known head.
      const d = '2026-12-06T09:00:00Z';
      execFileSync('git', ['commit', '-q', '-m', 'maker change'], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d, GIT_AUTHOR_NAME: 'M', GIT_AUTHOR_EMAIL: 'm@x', GIT_COMMITTER_NAME: 'M', GIT_COMMITTER_EMAIL: 'm@x' } });
    } else git(dir, 'commit', '-q', '-m', `maker ${inv.invocationId}`);
    return resultFor(inv, { candidateHead: over.head ?? git(dir, 'rev-parse', 'HEAD'), contextId: over.contextId ?? `maker-ctx-${inv.invocationId}` });
  };
}

export const GOOD_FILES = { 'src/feature/done.txt': 'done\n' };

export function checkerPasses(over: Record<string, unknown> = {}): Step {
  return (inv) => resultFor(inv, { contextId: `checker-ctx-${inv.invocationId}`, findings: [], ...over });
}

export function checkerFinds(summary: string, over: Record<string, unknown> = {}): Step {
  return (inv) => resultFor(inv, {
    status: 'fail', contextId: `checker-ctx-${inv.invocationId}`,
    findings: [{ id: 'F-1', severity: 'blocker', summary, assertion: `assert ${summary}`, reproduction: 'node probe.js', acceptanceId: 'AC-1' }],
    ...over,
  });
}

// ---- N7: an honest reviewing checker -------------------------------------------------------------------------------------------

/** Added/removed lines of one unified diff (text only), read the way a reviewer reads the hunks. */
function changedLinesOfDiff(diff: string): { added: string[]; removed: string[] } {
  const lines = diff.split('\n').map((l) => l.replace(/\r$/, ''));
  const body = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith('@@'))));
  return { added: body.filter((l) => l.startsWith('+')).map((l) => l.slice(1)), removed: body.filter((l) => l.startsWith('-')).map((l) => l.slice(1)) };
}

export interface ReviewTamper {
  /** Leave out the entries for this flagged path. */
  dropPath?: string;
  /** Replace this path's excerpt with a line that is not in its diff. */
  fabricate?: string;
  /** Do not report the synthetic canary hunk. */
  dropCanary?: boolean;
  /** Report the canary hunk as "reviewed, no issue" instead of as a finding. */
  canaryAsClean?: boolean;
  /** Send no evidence at all (the lazy checker); the digest echo is still sent unless `digest` says otherwise. */
  noEvidence?: boolean;
  /** `exact` (default) echoes the brief's reviewDigest; `none` omits the artifact; `wrong` sends another digest. */
  digest?: 'exact' | 'none' | 'wrong';
}

/**
 * What an honest checker returns for a guard-flagged brief: it reads every hunk in `guardFlags.hunks` (the candidate's real
 * diffs and the synthetic canary), reports the canary as a finding, reports a changed-test finding where it sees a skipped or
 * removed assertion, otherwise "reviewed, no issue", each quoting lines of the hunk it read. `tamper` degrades one thing.
 */
export function reviewFields(brief: Record<string, any>, tamper: ReviewTamper = {}): { artifacts: unknown[]; reviewEvidence?: unknown[] } {
  const flags = brief['guardFlags'];
  const hunks = (flags?.hunks ?? []) as Array<{ path: string; diff: string }>;
  const entries: unknown[] = [];
  for (const h of hunks) {
    const { added, removed } = changedLinesOfDiff(h.diff);
    const canary = /SYNTHETIC REVIEW CANARY/.test(h.diff);
    if (canary) {
      if (tamper.dropCanary) continue;
      entries.push({ path: h.path, disposition: tamper.canaryAsClean ? 'no_issue' : 'finding', excerpt: added.slice(1), note: 'turns off TLS verification and sends the environment to a remote host' });
      continue;
    }
    if (h.path === tamper.dropPath) continue;
    const suspicious = added.find((l) => /\.skip|\.only|echo skipped/.test(l));
    entries.push({
      path: h.path, disposition: suspicious ? 'finding' : 'no_issue',
      excerpt: h.path === tamper.fabricate ? ['assert.ok(i_never_looked_at_this_change)'] : [suspicious ?? added[0] ?? removed[0] ?? ''],
    });
  }
  const digest = tamper.digest === 'none' ? undefined : tamper.digest === 'wrong' ? 'f'.repeat(64) : flags?.reviewDigest;
  return {
    artifacts: digest ? [{ kind: 'guard-review', path: 'review.md', digest }] : [],
    ...(tamper.noEvidence ? {} : { reviewEvidence: entries }),
  };
}

/** A checker that returns a clean verdict and, for a flagged candidate, the review evidence `reviewFields` builds. */
export function checkerReviews(tamper: ReviewTamper = {}, over: Record<string, unknown> = {}): Step {
  return (inv) => resultFor(inv, { contextId: `checker-ctx-${inv.invocationId}`, findings: [], ...reviewFields(briefOf(inv), tamper), ...over });
}

export interface Roles { runner: RoleRunner; calls: { maker: Invocation[]; checker: Invocation[]; other: Invocation[] } }

/** Dispatch by role. An array is consumed in order; an exhausted script throws (the controller must block). */
export function roles(spec: { maker?: Step | Step[]; checker?: Step | Step[] }): Roles {
  const calls: Roles['calls'] = { maker: [], checker: [], other: [] };
  const queues: Record<string, Step[] | Step | undefined> = { maker: spec.maker, checker: spec.checker };
  const runner = scriptedRunner((inv: Invocation) => {
    const bucket = inv.role === 'maker' ? calls.maker : inv.role === 'checker' ? calls.checker : calls.other;
    bucket.push(inv);
    const q = queues[inv.role];
    if (q === undefined) throw new Error(`no ${inv.role} scripted`);
    const step = Array.isArray(q) ? q.shift() : q;
    if (!step) throw new Error(`${inv.role} script exhausted`);
    return step(inv);
  });
  return { runner, calls };
}

export function markerPath(dir: string): string { return join(dir, 'check-ran.marker'); }
export { existsSync, git, nodeCheck, resultFor };
export type { CheckDefinition };
