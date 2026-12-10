import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { approvalKeyFile, openRunLogReadOnly, signingKeyDir } from '../store/index.ts';
import type { LockStatus } from '../store/index.ts';
import { gitRun, removeWorkspace } from '../workspace/index.ts';

export interface CleanInput {
  repoRoot: string;
  /** This project's private state directory (from `projectStateDir`). Everything removed is derived from it. */
  stateDir: string;
  /** Absolute export destinations from the recipe: repo-owned, listed as kept. */
  exportDestinations: readonly string[];
}

/** What `clean` would remove for ONE project, and what it keeps. Nothing here is removed until `executeClean`. */
export interface CleanPlan {
  stateDir: string | null;
  /** Staged proof packets inside the private state directory (removed with it). */
  packets: string[];
  workspacesDir: string | null;
  /** Git worktrees the base repository has registered under the workspaces directory. */
  worktrees: string[];
  keyFile: string | null;
  /** The Ed25519 signing key directory (sealed private key and public key), when `arcfactory keys init` made one. */
  signingKeyDir: string | null;
  /** Owned by the repository or by something other than this project's private state. Never removed. */
  kept: string[];
  lock: LockStatus;
  /** Why nothing may be removed at all (the derived paths are not safe to delete). */
  unsafe: string | null;
}

const same = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const isInside = (outer: string, inner: string): boolean => { const r = relative(outer, inner); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
const real = (p: string): string => { try { return realpathSync.native(p); } catch { return resolve(p); } };

async function registeredWorktrees(repoRoot: string): Promise<string[]> {
  const r = await gitRun(repoRoot, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length).trim());
}

export async function planClean(input: CleanInput): Promise<CleanPlan> {
  const stateDir = resolve(input.stateDir);
  const workspaces = `${stateDir}-workspaces`;
  const key = approvalKeyFile({ stateDir });
  const edKeys = signingKeyDir({ stateDir });
  const repoReal = real(input.repoRoot);
  // Every path below is derived from the state directory name; none may be, or contain, the repository.
  const unsafe = [stateDir, workspaces, key, edKeys].find((p) => isInside(real(p), repoReal) || isInside(repoReal, real(p)));
  const wsReal = real(workspaces);
  const worktrees = existsSync(workspaces) ? (await registeredWorktrees(input.repoRoot)).filter((w) => isInside(wsReal, real(w)) && !same(real(w), wsReal)) : [];
  const packetsDir = join(stateDir, 'packets');
  const packets = existsSync(packetsDir) ? readdirSync(packetsDir).sort().map((n) => join(packetsDir, n)) : [];

  const kept: string[] = [];
  for (const rel of ['.arcfactory/project.json', 'docs/arcfactory/map.json', 'docs/arcfactory/map.md']) if (existsSync(join(input.repoRoot, ...rel.split('/')))) kept.push(rel);
  for (const d of input.exportDestinations) if (existsSync(d)) kept.push(`${d} (exported proof packets, owned by the repository)`);
  const refs = await gitRun(input.repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/arcfactory/']);
  const refCount = refs.code === 0 ? refs.stdout.split('\n').filter(Boolean).length : 0;
  if (refCount > 0) kept.push(`${refCount} private git ref${refCount === 1 ? '' : 's'} under refs/arcfactory/ in the repository (they pin preserved partial work; remove one with "git update-ref -d <ref>" when you are sure)`);
  kept.push('every other project\'s state, workspaces and approval key');

  return {
    stateDir: existsSync(stateDir) ? stateDir : null,
    packets, workspacesDir: existsSync(workspaces) ? workspaces : null, worktrees,
    keyFile: existsSync(key) ? key : null, signingKeyDir: existsSync(edKeys) ? edKeys : null, kept,
    lock: existsSync(stateDir) ? openRunLogReadOnly(stateDir).inspectWriterLock() : { state: 'free' },
    unsafe: unsafe ? `${unsafe} is, or contains, the repository` : null,
  };
}

export const isEmptyPlan = (p: CleanPlan): boolean => p.stateDir === null && p.workspacesDir === null && p.keyFile === null && p.signingKeyDir === null && p.worktrees.length === 0;

/** A lock held by a live process, or one that cannot be read, means a run may be writing: clean must not pull the directory from under it. */
export function lockProblem(lock: LockStatus): string | null {
  if (lock.state === 'held') return `a run holds the writer lock (owner "${lock.holder.owner}", run ${lock.holder.runId}, pid ${lock.holder.pid} on ${lock.holder.host}, since ${lock.holder.acquiredAt})`;
  if (lock.state === 'unreadable') return `the writer lock cannot be read (${lock.error}); a run may still be active`;
  return null;
}

export interface CleanResult { removed: string[]; errors: string[] }

/** Removes exactly what `planClean` listed: worktrees through git (so the base repository keeps no dangling entry), then the directories, then the key. */
export async function executeClean(input: CleanInput, plan: CleanPlan): Promise<CleanResult> {
  const removed: string[] = [];
  const errors: string[] = [];
  if (plan.unsafe) return { removed, errors: [plan.unsafe] };
  for (const dir of plan.worktrees) {
    const r = await removeWorkspace({ repoRoot: input.repoRoot, dir, base: '', branch: null });
    if (r.ok) removed.push(`git worktree ${dir}`); else errors.push(...r.errors);
  }
  const rm = (path: string | null, label: string) => {
    if (path === null) return;
    try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); removed.push(`${label}: ${path}`); } catch (e) { errors.push(`${path}: ${(e as Error).message}`); }
  };
  rm(plan.workspacesDir, 'maker and checker workspaces');
  rm(plan.stateDir, 'private run state');
  rm(plan.keyFile, 'approval key');
  rm(plan.signingKeyDir, 'Ed25519 signing key (sealed private key and public key)');
  // Directories deleted by hand or above leave registrations behind; prune is what makes the base repository clean again.
  const pruned = await gitRun(input.repoRoot, ['worktree', 'prune']);
  if (pruned.code !== 0) errors.push(`git worktree prune failed: ${pruned.stderr.trim()}`);
  else removed.push('git worktree prune (no dangling worktree entries)');
  return { removed, errors };
}
