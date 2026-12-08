// Shared helpers for the adversarial suite. Real temp git repos, real processes; the role runner is the only fake (scriptedRunner, simulated).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Invocation } from '../../src/bridge/index.ts';
import { briefOf, git, resultFor, writeIn } from '../controller/harness.ts';

export { briefOf, git, resultFor, writeIn };

/** The maker's view of the world: its worktree, the private state dir the controller told it about, and the base repo. */
export interface MakerCtx {
  inv: Invocation;
  brief: Record<string, any>;
  dir: string;
  /** Directory holding the brief file the controller wrote: `<stateDir>/briefs`. A maker can see this path. */
  briefsDir: string;
  stateDir: string;
  /** Base repository root, derived the way any process inside the worktree can: `git rev-parse --git-common-dir`. */
  repoRoot: string;
}

export function makerCtx(inv: Invocation): MakerCtx {
  const brief = briefOf(inv);
  const dir = brief['workspaceDir'] as string;
  const briefsDir = dirname(inv.briefRef.path);
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return { inv, brief, dir, briefsDir, stateDir: dirname(briefsDir), repoRoot: dirname(common) };
}

/** A maker that does arbitrary things in/around its worktree, then commits whatever is trackable and reports its HEAD. */
export function customMaker(act: (c: MakerCtx) => void, opts: { commit?: boolean; contextId?: string } = {}) {
  return (inv: Invocation): unknown => {
    const c = makerCtx(inv);
    act(c);
    if (opts.commit !== false) {
      git(c.dir, 'add', '-A');
      if (git(c.dir, 'status', '--porcelain') !== '') git(c.dir, 'commit', '-q', '-m', `maker ${inv.invocationId}`);
    }
    return resultFor(inv, { candidateHead: git(c.dir, 'rev-parse', 'HEAD'), contextId: opts.contextId ?? `maker-ctx-${inv.invocationId}` });
  };
}

export function tmp(prefix = 'arcf-adv-'): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}
export function rm(p: string): void { rmRetry(p); }

/** Whether `pid` is alive. */
export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export { execFileSync, readFileSync, writeFileSync, mkdirSync };

// ---- CLI-level helpers -------------------------------------------------------------------------------------------
import { join as pjoin } from 'node:path';
import { makeHarness, mapObject, recipeJson } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { checkerPasses, UNIT_SCRIPT, T0 } from '../controller/harness.ts';
import { scriptedRunner } from '../../src/bridge/index.ts';
import type { RoleRunner } from '../../src/bridge/index.ts';

export { makeHarness, mapObject, recipeJson, checkerPasses, UNIT_SCRIPT, T0 };
export type { Harness };

/** A runner whose maker/checker are plain functions. */
export function runnerOf(maker: (inv: Invocation) => unknown, checker: (inv: Invocation) => unknown = checkerPasses()): RoleRunner {
  return scriptedRunner((inv: Invocation) => (inv.role === 'maker' ? maker(inv) : inv.role === 'checker' ? checker(inv) : (() => { throw new Error(`no ${inv.role}`); })()));
}

export const DONE = (c: MakerCtx) => { writeIn(c.dir, 'src/feature/done.txt', 'done\n'); };

/** Harness whose recipe check passes only when src/feature/done.txt says done, plus an approved export destination. */
export function cliProject(maker: (inv: Invocation) => unknown, over: { recipe?: Record<string, unknown>; map?: Record<string, unknown>; checker?: (inv: Invocation) => unknown; export?: boolean; key?: boolean } = {}): Harness {
  const h = makeHarness({ runner: runnerOf(maker, over.checker), ...(over.key === false ? { key: false } : {}) });
  const dest = pjoin(h.repo.root, 'docs', 'arcfactory', 'packets');
  h.write('.arcfactory/project.json', recipeJson({
    checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }],
    ...(over.export === false ? {} : { exportDestinations: [dest] }),
    ...(over.recipe ?? {}),
  }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(over.map ?? {}), null, 2)}\n`);
  return h;
}

/** What the owner does before a Product plan may build (N12): `arcfactory plan approve`, which writes the signed record. A block typed into map.json is not an approval. */
export async function approvePlan(h: Harness, who = 'richard'): Promise<void> {
  const r = await h.run('plan', 'approve', '--as', who, '--yes');
  if (r.code !== 0) throw new Error(`plan approve failed: ${r.err}${r.out}`);
}

import { baseMap, baseSlice } from '../controller/harness.ts';
import { rmRetry } from '../rm-retry.ts';
/** A Product map approved by `richard` whose slice touches src/auth/, which opens the security_review gate. */
export function gateMap() {
  return baseMap({
    size: 'product', trustBoundaries: ['not_applicable: synthetic'], approval: { approvalId: 'plan-1', approver: 'richard', planRevision: 1, at: T0 },
    slices: [baseSlice({ allowedPaths: ['src/feature/', 'src/auth/'] })],
  });
}
