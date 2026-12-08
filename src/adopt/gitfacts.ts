import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { gitRun } from '../workspace/index.ts';
import { cleanText } from './safe.ts';

export interface GitFacts {
  isRepo: boolean;
  /** The surveyed path is the work tree root (false: it is a subdirectory of one). Null when not a repository. */
  isRoot: boolean | null;
  branch: string | null;
  /** True when the repository has no commit yet. */
  unborn: boolean | null;
  dirty: boolean | null;
  changedEntries: number | null;
  hashFormat: 'sha1' | 'sha256' | null;
  /** Names only, never URLs. */
  remotes: string[];
  worktreeSupport: boolean | null;
  shallow: boolean | null;
  gitVersion: string | null;
}

// Read-only git. No option here writes: GIT_OPTIONAL_LOCKS=0 stops `status` refreshing the index, and core.fsmonitor=false stops a repository's own
// config from naming a program for `status` to run. Remote URLs are never read (they can carry credentials).
const RO_ENV = { GIT_OPTIONAL_LOCKS: '0' };
const NO_FSMONITOR = ['-c', 'core.fsmonitor=false'];

const NOT_A_REPO: GitFacts = { isRepo: false, isRoot: null, branch: null, unborn: null, dirty: null, changedEntries: null, hashFormat: null, remotes: [], worktreeSupport: null, shallow: null, gitVersion: null };

function real(p: string): string { try { return realpathSync.native(resolve(p)); } catch { return resolve(p); } }

export async function readGitFacts(root: string): Promise<GitFacts> {
  const inside = await gitRun(root, [...NO_FSMONITOR, 'rev-parse', '--is-inside-work-tree'], RO_ENV);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return { ...NOT_A_REPO, gitVersion: await version(root) };
  const top = (await gitRun(root, [...NO_FSMONITOR, 'rev-parse', '--show-toplevel'], RO_ENV)).stdout.trim();
  const head = await gitRun(root, [...NO_FSMONITOR, 'rev-parse', '--verify', '-q', 'HEAD'], RO_ENV);
  const unborn = head.code !== 0;
  const sym = await gitRun(root, [...NO_FSMONITOR, 'symbolic-ref', '--short', '-q', 'HEAD'], RO_ENV);
  const branch = sym.code === 0 && sym.stdout.trim() !== '' ? cleanText(sym.stdout.trim()) : unborn ? null : 'detached';
  const fmt = await gitRun(root, [...NO_FSMONITOR, 'rev-parse', '--show-object-format'], RO_ENV);
  let hashFormat: GitFacts['hashFormat'] = fmt.code === 0 && (fmt.stdout.trim() === 'sha1' || fmt.stdout.trim() === 'sha256') ? (fmt.stdout.trim() as 'sha1' | 'sha256') : null;
  if (hashFormat === null && !unborn) hashFormat = head.stdout.trim().length === 64 ? 'sha256' : head.stdout.trim().length === 40 ? 'sha1' : null;
  const status = await gitRun(root, [...NO_FSMONITOR, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'], RO_ENV);
  const entries = status.code === 0 ? status.stdout.split('\0').filter((s) => s !== '').length : null;
  const remote = await gitRun(root, [...NO_FSMONITOR, 'remote'], RO_ENV);
  const wt = await gitRun(root, [...NO_FSMONITOR, 'worktree', 'list', '--porcelain'], RO_ENV);
  const shallow = await gitRun(root, [...NO_FSMONITOR, 'rev-parse', '--is-shallow-repository'], RO_ENV);
  return {
    isRepo: true, isRoot: top !== '' ? real(top) === real(root) : null, branch, unborn,
    dirty: entries === null ? null : entries > 0, changedEntries: entries, hashFormat,
    remotes: remote.code === 0 ? remote.stdout.split(/\r?\n/).map((s) => cleanText(s.trim())).filter(Boolean) : [],
    worktreeSupport: wt.code === 0, shallow: shallow.code === 0 ? shallow.stdout.trim() === 'true' : null, gitVersion: await version(root),
  };
}

async function version(root: string): Promise<string | null> {
  const v = await gitRun(root, ['--version']);
  const m = /(\d+\.\d+(?:\.\d+)?)/.exec(v.stdout);
  return v.code === 0 && m ? m[1]! : null;
}
