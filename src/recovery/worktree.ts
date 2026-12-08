import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { gitRun } from '../workspace/index.ts';

export interface WorktreeFacts {
  /** The directory exists on disk. */
  exists: boolean;
  /** `git worktree list` in the base repo names it. */
  registered: boolean;
  /** Checked-out commit, when it is a usable worktree. */
  head: string | null;
  /** HEAD is the frozen base or a descendant of it. */
  descendsFromBase: boolean;
  /** Uncommitted tracked or untracked changes. */
  dirty: boolean;
}

function normal(p: string): string {
  let r = path.resolve(p);
  try { r = realpathSync.native(r); } catch { /* does not exist yet: compare the resolved path as given */ }
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export async function registeredWorktrees(repoRoot: string): Promise<string[]> {
  const list = await gitRun(repoRoot, ['worktree', 'list', '--porcelain']);
  return list.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => normal(l.slice('worktree '.length).trim()));
}

/** Reads what is actually on disk and in git; changes nothing. */
export async function worktreeFacts(repoRoot: string, dir: string, base: string): Promise<WorktreeFacts> {
  const exists = existsSync(dir);
  const registered = (await registeredWorktrees(repoRoot)).includes(normal(dir));
  if (!exists || !registered) return { exists, registered, head: null, descendsFromBase: false, dirty: false };
  const head = await gitRun(dir, ['rev-parse', 'HEAD']);
  if (head.code !== 0) return { exists, registered, head: null, descendsFromBase: false, dirty: false };
  const anc = await gitRun(dir, ['merge-base', '--is-ancestor', base, 'HEAD']);
  const status = await gitRun(dir, ['status', '--porcelain']);
  return { exists, registered, head: head.stdout.trim(), descendsFromBase: anc.code === 0, dirty: status.stdout.trim() !== '' };
}
