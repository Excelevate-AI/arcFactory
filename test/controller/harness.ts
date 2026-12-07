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

export const PINNED = 'arcstack-1.4.0';
export const T0 = '2026-12-06T10:00:00.000Z';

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
    deps: (o = {}) => ({ repoRoot: repo.root, stateDir, store, policy, map, runner, clock, mode: over.mode ?? 'guided', ids, ...o }),
    types: (runId) => { const r = store.readRun(runId); if (!r.ok) throw new Error(r.errors.join(';')); return r.value.map((e) => e.type); },
    cleanup: () => { repo.cleanup(); rmSync(dirname(stateDir), { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); },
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
