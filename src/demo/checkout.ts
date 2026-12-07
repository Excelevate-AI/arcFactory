// Throwaway detached checkouts of an exact commit, used to re-run a command against that candidate.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Checkout { dir: string; cleanup(): void }

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** True when `head` is a commit the repository's object store holds. */
export function hasCommit(repoRoot: string, head: string): boolean {
  try { git(repoRoot, 'cat-file', '-e', `${head}^{commit}`); return true; } catch { return false; }
}

/** `git worktree add --detach` at `head` in a fresh temp dir; cleanup removes the worktree and its registration. */
export function checkoutAt(repoRoot: string, head: string): Checkout {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcfactory-demo-checkout-')));
  const dir = join(parent, 'work');
  git(repoRoot, 'worktree', 'add', '--detach', dir, head);
  return {
    dir,
    cleanup() {
      try { git(repoRoot, 'worktree', 'remove', '--force', dir); } catch { /* removed below */ }
      rmSync(parent, { recursive: true, force: true });
      try { git(repoRoot, 'worktree', 'prune'); } catch { /* nothing to prune */ }
    },
  };
}

export interface Rerun { exitCode: number; output: string }

/** Run `command args` (no shell) in `cwd` and report the exit code and combined output. */
export function rerun(cwd: string, command: string, args: string[]): Rerun {
  const r = spawnSync(command, args, { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  return { exitCode: r.status ?? -1, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}` };
}
