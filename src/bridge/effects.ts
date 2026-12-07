import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { sha256Hex, digestOf } from '../domain/digest.ts';
import type { BridgePolicy } from './schema.ts';

const execFileAsync = promisify(execFile);

/** Log directories the arcStack factory skill writes to (new and legacy names). */
const LOG_DIRS = ['.arcstack', '.estack'] as const;
/** e.g. run-log.jsonl, factory_run_log.md, arcstack-runlog.json, estack.log */
const RUN_LOG_NAME = /^(?:.*[-_.])?(?:run|factory|arcstack|estack)[-_.]?log(?:[-_.].*)?$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const SMALL_FILE = 1024 * 1024;

export interface EffectSnapshot {
  refs: Record<string, string>;                 // full refname -> object id
  remotes: string;                              // `remote.*` git config, sorted
  logDirs: Record<string, string | null>;       // log dir name -> content digest (null = absent)
  runLogFiles: Record<string, string>;          // repo-relative (posix) path -> content digest
  gitDirFiles: Record<string, string>;          // direct files of .git -> digest (for PR markers)
  /** Pushes the worktree's own pre-push hook refused (a push to a path or URL leaves no ref or config trace). '' when none. */
  pushAttempts: string;
}

export interface EffectPolicy extends BridgePolicy {
  /** Names of files under `.git/` whose appearance or change evidences an opened PR. */
  prMarkerFiles?: readonly string[];
  /** Returns true if a PR was opened since the snapshot. Default: none. */
  prProbe?: () => boolean | Promise<boolean>;
}

export type ViolationKind = 'repo_log' | 'push' | 'remote_config' | 'pull_request';
export interface EffectViolation { kind: ViolationKind; detail: string }

async function git(repoRoot: string, args: string[], okCodes: number[] = []): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'number' && okCodes.includes(code)) return '';
    throw new Error(`git ${args.join(' ')} failed in ${repoRoot}: ${(e as Error).message}`);
  }
}

const posix = (p: string) => p.split(sep).join('/');

async function filesUnder(dir: string, skip: (name: string) => boolean): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const ent of await readdir(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      if (ent.isDirectory()) { if (!skip(ent.name)) await walk(full); }
      else if (ent.isFile()) out.push(full);
    }
  };
  await walk(dir);
  return out.sort();
}

const fileDigest = async (p: string) => sha256Hex(await readFile(p));

async function dirDigest(dir: string): Promise<string | null> {
  try { if (!(await stat(dir)).isDirectory()) return null; } catch { return null; }
  const entries: Array<[string, string]> = [];
  for (const f of await filesUnder(dir, () => false)) entries.push([posix(relative(dir, f)), await fileDigest(f)]);
  return digestOf(entries);
}

/** Captures everything the Gate 0 side-effect guard compares. Rejects if `repoRoot` is not a git repo. */
export async function snapshotEffects(repoRoot: string): Promise<EffectSnapshot> {
  const refs: Record<string, string> = {};
  const refOut = await git(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)']);
  for (const line of refOut.split('\n')) {
    const i = line.lastIndexOf(' ');
    if (i > 0) refs[line.slice(0, i)] = line.slice(i + 1);
  }

  // exit 1 = no matching keys (no remotes configured)
  const cfg = await git(repoRoot, ['config', '--local', '--get-regexp', '^remote\\.'], [1]);
  const remotes = cfg.split('\n').filter(Boolean).sort().join('\n');

  const logDirs: Record<string, string | null> = {};
  for (const name of LOG_DIRS) logDirs[name] = await dirDigest(join(repoRoot, name));

  const runLogFiles: Record<string, string> = {};
  const skip = (n: string) => SKIP_DIRS.has(n) || (LOG_DIRS as readonly string[]).includes(n);
  for (const f of await filesUnder(repoRoot, skip)) {
    const base = f.slice(f.lastIndexOf(sep) + 1);
    if (RUN_LOG_NAME.test(base)) runLogFiles[posix(relative(repoRoot, f))] = await fileDigest(f);
  }

  const gitDirFiles: Record<string, string> = {};
  const gitDir = join(repoRoot, '.git');
  try {
    for (const ent of await readdir(gitDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const p = join(gitDir, ent.name);
      const size = (await stat(p)).size;
      gitDirFiles[ent.name] = size <= SMALL_FILE ? await fileDigest(p) : `size:${size}`;
    }
  } catch { /* .git may be a file (worktree) or unreadable; markers then cannot be seen */ }

  let pushAttempts = '';
  try {
    // Written by the pre-push hook `restrictWorktree` installs (workspace/index.ts PUSH_ATTEMPTS_FILE); absent in a plain repo.
    const gd = (await git(repoRoot, ['rev-parse', '--absolute-git-dir'])).trim();
    pushAttempts = await readFile(join(gd, 'arcfactory-hooks', 'push-attempts.log'), 'utf8');
  } catch { /* no hook installed here, or no git dir to read */ }

  return { refs, remotes, logDirs, runLogFiles, gitDirFiles, pushAttempts };
}

function diffKeys(a: Record<string, string | null>, b: Record<string, string | null>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]).sort();
}

/** Returns every effect between two snapshots that `policy` does not approve. Empty = clean. */
export async function detectUnapprovedEffects(
  before: EffectSnapshot,
  after: EffectSnapshot,
  policy: EffectPolicy,
): Promise<EffectViolation[]> {
  const v: EffectViolation[] = [];

  if (!policy.allowRepoLog) {
    for (const d of diffKeys(before.logDirs, after.logDirs)) {
      v.push({ kind: 'repo_log', detail: `${d}/ ${before.logDirs[d] ? 'changed' : 'appeared'}` });
    }
    for (const f of diffKeys(before.runLogFiles, after.runLogFiles)) {
      v.push({ kind: 'repo_log', detail: `run log file ${f} ${before.runLogFiles[f] ? 'changed' : 'appeared'}` });
    }
  }

  if (!policy.allowPush) {
    const remoteRefs = (r: Record<string, string>) =>
      Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith('refs/remotes/')));
    for (const r of diffKeys(remoteRefs(before.refs), remoteRefs(after.refs))) {
      const how = !(r in before.refs) ? 'new' : !(r in after.refs) ? 'removed' : 'updated';
      v.push({ kind: 'push', detail: `${how} remote ref ${r}` });
    }
    if (before.remotes !== after.remotes) v.push({ kind: 'remote_config', detail: 'remote configuration changed' });
    if ((before.pushAttempts ?? '') !== (after.pushAttempts ?? '')) {
      const added = (after.pushAttempts ?? '').slice((before.pushAttempts ?? '').length).split('\n').filter(Boolean);
      v.push({ kind: 'push', detail: `push attempted to a path or URL (refused by the worktree hook): ${added.join('; ') || 'record changed'}` });
    }
  }

  if (!policy.allowPr) {
    for (const m of policy.prMarkerFiles ?? []) {
      if (before.gitDirFiles[m] !== after.gitDirFiles[m] && after.gitDirFiles[m] !== undefined) {
        v.push({ kind: 'pull_request', detail: `PR marker .git/${m} present` });
      }
    }
    if (policy.prProbe && (await policy.prProbe())) {
      v.push({ kind: 'pull_request', detail: 'probe reports a PR was opened' });
    }
  }
  return v;
}
