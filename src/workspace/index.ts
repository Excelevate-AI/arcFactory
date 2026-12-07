import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { type Result, ok, fail } from '../domain/result.ts';
import { isCommitId, TREE_ENTRY } from '../domain/commit.ts';
import { digestOf, sha256Hex } from '../domain/digest.ts';
import type { Candidate, Clock, Sha } from '../domain/types.ts';
import { unsafeSymlinks } from './materialize.ts';

export { materializeHead, removeMaterialized, symlinkEscapes, treeDigest, unsafeSymlinks, verifyMaterialized } from './materialize.ts';
export type { Materialized, MaterializeOptions } from './materialize.ts';

export interface Workspace {
  repoRoot: string;
  dir: string;
  base: Sha;
  /** Named branch the worktree is on, or null when detached. */
  branch: string | null;
}

/** Name of the file, inside a maker worktree's `arcfactory-hooks` git directory, where its pre-push hook records each refused push. */
export const PUSH_ATTEMPTS_FILE = 'push-attempts.log';

export interface GitOutput { code: number; stdout: string; stderr: string }

/** Run git with an args array (never a shell). Never throws on a non-zero exit. */
/** Worktrees and candidate commits must hold exactly the committed bytes: no CRLF conversion whatever the user's git config says. */
const BYTE_EXACT = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.eol=lf'];

export function gitRun(cwd: string, args: string[], env?: Record<string, string>): Promise<GitOutput> {
  return new Promise((resolve) => {
    execFile('git', [...BYTE_EXACT, ...args], { cwd, env: env ? { ...process.env, ...env } : process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? err?.message ?? '') });
    });
  });
}

export async function headSha(repo: string): Promise<Sha> {
  const r = await gitRun(repo, ['rev-parse', 'HEAD']);
  return r.stdout.trim();
}

export async function isClean(repo: string): Promise<boolean> {
  const r = await gitRun(repo, ['status', '--porcelain']);
  return r.code === 0 && r.stdout.trim() === '';
}

export interface CreateWorkspaceOptions { repoRoot: string; base: string; dir: string; branch?: string; stateDir?: string }

/** Resolve a path through symlinks even when the leaf (or several parents) does not exist yet. */
function realResolve(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/** True when `inner` equals or is below `outer`. */
export function isInside(outer: string, inner: string): boolean {
  const rel = relative(realResolve(outer), realResolve(inner));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export async function createWorkspace(opts: CreateWorkspaceOptions): Promise<Result<Workspace>> {
  const { repoRoot, dir, branch } = opts;
  if (isInside(repoRoot, dir)) return fail(`workspace dir must be outside the repository: ${dir}`);
  if (opts.stateDir && isInside(opts.stateDir, dir)) return fail(`workspace dir must be outside the private state dir: ${dir}`);
  if (branch !== undefined && !/^[A-Za-z0-9._\/-]+$/.test(branch)) return fail(`unsupported branch name: ${branch}`);
  if (existsSync(dir) && readdirSync(dir).length > 0) return fail(`workspace dir exists and is not empty: ${dir}`);

  const resolved = await gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`]);
  const base = resolved.stdout.trim();
  if (resolved.code !== 0 || !isCommitId(base)) return fail(`base is not a known commit: ${opts.base}`);

  const args = branch
    ? ['worktree', 'add', '-b', branch, dir, base]
    : ['worktree', 'add', '--detach', dir, base];
  const add = await gitRun(repoRoot, args);
  if (add.code !== 0) return fail(`git worktree add failed: ${add.stderr.trim()}`);
  const ws: Workspace = { repoRoot, dir, base, branch: branch ?? null };
  const locked = await restrictWorktree(ws);
  if (!locked.ok) {
    await removeWorkspace(ws);
    return locked;
  }
  return ok(ws);
}

/**
 * Per-worktree guard rails so an honest-but-sloppy or confused maker cannot reach outside its worktree
 * (AF-013): no network transports (so no push/fetch), and a reference-transaction hook that rejects any
 * ref update except the worktree's own HEAD/branch (so no tags, other branches, stash, or remote-tracking
 * refs in the shared repository). This is defense in depth, not a sandbox: a maker that rewrites its own
 * git config can undo it; real containment is the role permission layer.
 */
export async function restrictWorktree(ws: Workspace): Promise<Result<true>> {
  const ext = await gitRun(ws.repoRoot, ['config', 'extensions.worktreeConfig', 'true']);
  if (ext.code !== 0) return fail(`could not enable per-worktree config: ${ext.stderr.trim()}`);
  const gd = await gitRun(ws.dir, ['rev-parse', '--absolute-git-dir']);
  if (gd.code !== 0) return fail(`could not locate worktree git dir: ${gd.stderr.trim()}`);
  const hooks = join(gd.stdout.trim(), 'arcfactory-hooks');
  mkdirSync(hooks, { recursive: true });
  const script = [
    '#!/bin/sh',
    '[ "$1" = "prepared" ] || { cat >/dev/null; exit 0; }',
    'while read old new ref; do',
    '  case "$ref" in',
    '    refs/bisect/*|refs/worktree/*) ;;',
    ...(ws.branch ? [`    refs/heads/${ws.branch}) ;;`] : []),
    '    refs/*) echo "arcFactory: the maker may only move its own worktree branch (refused: $ref)" >&2; exit 1 ;;',
    '    *) ;;', // HEAD and pseudo-refs (ORIG_HEAD, MERGE_HEAD, CHERRY_PICK_HEAD, ...) are local to this worktree
    '  esac',
    'done',
    '',
  ].join('\n');
  const hookPath = join(hooks, 'reference-transaction');
  writeFileSync(hookPath, script, { mode: 0o755 });
  // A push to a path or URL (not a named remote) changes no local ref or config, so the effect guard cannot see it afterwards.
  // This hook refuses every push from the worktree and leaves a record the controller reads (PUSH_ATTEMPTS_FILE). It is
  // bypassed by `git push --no-verify` or a replaced `core.hooksPath`; the env the runner gets (GIT_ALLOW_PROTOCOL) is the other layer.
  const log = join(hooks, PUSH_ATTEMPTS_FILE).replaceAll('\\', '/').replaceAll("'", "'\\''");
  const prePush = ['#!/bin/sh', `echo "push $1 $2" >> '${log}'`, 'echo "arcFactory: the maker may not push (refused)" >&2', 'cat >/dev/null', 'exit 1', ''].join('\n');
  writeFileSync(join(hooks, 'pre-push'), prePush, { mode: 0o755 });
  const cfg: Array<[string, string]> = [['core.hooksPath', hooks.replaceAll('\\', '/')], ['protocol.allow', 'never']];
  for (const [k, v] of cfg) {
    const r = await gitRun(ws.dir, ['config', '--worktree', k, v]);
    if (r.code !== 0) return fail(`could not set ${k}: ${r.stderr.trim()}`);
  }
  return ok(true);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Remove the worktree and prune its registration. Idempotent; tolerates a directory already deleted by a crash.
 * On Windows a process that just exited (git, a check) can still hold files for a moment, so removal is retried
 * before it is reported; the failure carries git's own reason.
 */
export async function removeWorkspace(ws: Workspace, opts: { attempts?: number } = {}): Promise<Result<true>> {
  const attempts = Math.max(1, opts.attempts ?? 8);
  let lastGit = '';
  let lastFs = '';
  for (let attempt = 0; attempt < attempts && existsSync(ws.dir); attempt++) {
    if (attempt > 0) await sleep(150 * attempt);
    const removed = await gitRun(ws.repoRoot, ['worktree', 'remove', '--force', '--force', ws.dir]);
    lastGit = removed.stderr.trim();
    if (!existsSync(ws.dir)) break;
    try { rmSync(ws.dir, { recursive: true, force: true, ...(attempts > 1 ? { maxRetries: 5, retryDelay: 100 } : {}) }); } catch (e) { lastFs = (e as Error).message; }
  }
  if (existsSync(ws.dir)) return fail(`could not delete ${ws.dir}: ${lastFs || lastGit || 'unknown reason'}`);
  const pruned = await gitRun(ws.repoRoot, ['worktree', 'prune']);
  if (pruned.code !== 0) return fail(`git worktree prune failed: ${pruned.stderr.trim()}`);
  return ok(true);
}

async function mustGit(cwd: string, args: string[]): Promise<string> {
  const r = await gitRun(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout.replaceAll('\r\n', '\n');
}

/**
 * Digest of everything a maker must not be able to change in the base repo (AF-013):
 * HEAD, current branch, working-tree status and content, every ref, and the stash list.
 */
export async function repoFingerprint(repoRoot: string): Promise<string> {
  const [head, branch, status, trackedDiff, untracked, refs, stash] = await Promise.all([
    gitRun(repoRoot, ['rev-parse', 'HEAD']).then((r) => r.stdout.trim()),
    gitRun(repoRoot, ['symbolic-ref', '-q', 'HEAD']).then((r) => r.stdout.trim()),
    mustGit(repoRoot, ['status', '--porcelain']),
    mustGit(repoRoot, ['diff', 'HEAD', '--binary']),
    mustGit(repoRoot, ['ls-files', '-o', '--exclude-standard', '-z']),
    mustGit(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)']),
    mustGit(repoRoot, ['stash', 'list', '--format=%H']),
  ]);
  const untrackedContent: Record<string, string> = {};
  for (const rel of untracked.split('\0').filter(Boolean)) {
    try { untrackedContent[rel] = sha256Hex(readFileSync(join(repoRoot, rel))); } catch { untrackedContent[rel] = 'unreadable'; }
  }
  return digestOf({ head, branch, status, trackedDiff: sha256Hex(trackedDiff), untrackedContent, refs, stash });
}

export interface CaptureOptions { sliceId: string; attempt: number; clock: Clock; message?: string }

const AUTHOR_NAME = 'arcFactory';
const AUTHOR_EMAIL = 'arcfactory@localhost';

/** Environment-independent identity and no signing/hooks/templates: the same content gives the same commit. */
function emptyHooksDir(): string {
  const d = join(tmpdir(), 'arcfactory-no-hooks');
  mkdirSync(d, { recursive: true });
  return d;
}

function commitConfig(): string[] {
  return ['-c', `user.name=${AUTHOR_NAME}`, '-c', `user.email=${AUTHOR_EMAIL}`, '-c', 'commit.gpgsign=false',
    '-c', `core.hooksPath=${emptyHooksDir()}`, '-c', 'core.autocrlf=false'];
}

/**
 * Freeze the worktree into an exact candidate: commit everything the maker left uncommitted (respecting
 * .gitignore), then describe base..head. Maker-made commits are kept; the candidate is whatever HEAD is.
 */
export async function captureCandidate(ws: Workspace, opts: CaptureOptions): Promise<Result<Candidate>> {
  const at = opts.clock.now().toISOString();

  const anc = await gitRun(ws.dir, ['merge-base', '--is-ancestor', ws.base, 'HEAD']);
  if (anc.code !== 0) return fail(`worktree HEAD does not descend from base ${ws.base}`);

  // A gitlink the maker staged or committed is judged before `add -A`, which would silently drop one whose directory is absent.
  const staged0 = await changedGitlinks(ws.dir, ws.base, null);
  if (staged0.length > 0) return fail(`submodule (gitlink) changed, which checks and the checker cannot observe: ${staged0.join(', ')}`);
  const add = await gitRun(ws.dir, ['add', '-A']);
  if (add.code !== 0) return fail(`git add failed: ${add.stderr.trim()}`);
  const staged = await gitRun(ws.dir, ['diff', '--cached', '--quiet']);
  if (staged.code === 1) {
    const msg = opts.message ?? `arcFactory candidate ${opts.sliceId} attempt ${opts.attempt}`;
    const date = Math.floor(Date.parse(at) / 1000);
    const commit = await gitRun(ws.dir, [...commitConfig(), 'commit', '--no-verify', '--no-gpg-sign', '-q', '-m', msg,
      '--date', `${date} +0000`], { GIT_COMMITTER_DATE: `${date} +0000`, GIT_AUTHOR_DATE: `${date} +0000` });
    if (commit.code !== 0) return fail(`git commit failed: ${(commit.stderr || commit.stdout).trim()}`);
  } else if (staged.code !== 0) {
    return fail(`git diff --cached failed: ${staged.stderr.trim()}`);
  }

  const head = await headSha(ws.dir);
  const diff = await gitRun(ws.dir, ['diff', '--name-only', '-z', '--no-renames', ws.base, head]);
  if (diff.code !== 0) return fail(`git diff failed: ${diff.stderr.trim()}`);
  const changedPaths = diff.stdout.split('\0').filter(Boolean).map((p) => p.replaceAll('\\', '/')).sort();
  if (changedPaths.length === 0) return fail('no_changes');
  const gitlinks = await changedGitlinks(ws.dir, ws.base, head);
  if (gitlinks.length > 0) return fail(`submodule (gitlink) changed, which checks and the checker cannot observe: ${gitlinks.join(', ')}`);
  const links = await escapingSymlinks(ws.dir, ws.base, head);
  if (links.length > 0) return fail(`symlink(s) point outside the repository: ${links.join(', ')}`);
  return ok({ sliceId: opts.sliceId, attempt: opts.attempt, base: ws.base, head, changedPaths, capturedAt: at });
}

/**
 * Changed paths whose old or new git mode is 160000 (a submodule pointer, N2). The pointer names a commit of another repository;
 * materialization writes an empty directory there, so no check ever ran against it and no checker saw it. Any change is refused
 * (a candidate cannot be "ready" on code that was never present), and the path is listed.
 */
async function changedGitlinks(dir: string, base: Sha, head: Sha | null): Promise<string[]> {
  // `head === null` compares the index (which holds HEAD plus anything staged) with base.
  const raw = await gitRun(dir, head === null ? ['diff-index', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', base] : ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, head]);
  if (raw.code !== 0) return [`diff could not be read: ${raw.stderr.trim()}`];
  const parts = raw.stdout.split('\0');
  const out: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) /.exec(parts[i]!);
    if (m && (m[1] === '160000' || m[2] === '160000')) out.push(parts[i + 1]!.replaceAll('\\', '/'));
  }
  return out;
}

/**
 * Symlinks of the candidate tree (git mode 120000) that are unsafe once the other links of the same tree are followed: absolute,
 * leaving the repository, or looping (N1; D18). Scope checking is on path names; a link inside an allowed directory could otherwise let
 * a check or a reviewer read, or a later export write, elsewhere. The whole head tree is resolved, not only the changed links,
 * because changing `d` can redirect an unchanged `e` that passes through it. Returns `path -> target` descriptions.
 */
async function escapingSymlinks(dir: string, _base: Sha, head: Sha): Promise<string[]> {
  const tree = await gitRun(dir, ['ls-tree', '-r', '-z', '--full-tree', head]);
  if (tree.code !== 0) return [`tree could not be read: ${tree.stderr.trim()}`];
  const links = new Map<string, string>();
  for (const rec of tree.stdout.split('\0').filter(Boolean)) {
    const m = TREE_ENTRY.exec(rec);
    if (!m || m[1] !== '120000') continue;
    const blob = await gitRun(dir, ['cat-file', 'blob', m[3]!]);
    if (blob.code !== 0) return [`${m[4]!.replaceAll('\\', '/')} -> unreadable`];
    links.set(m[4]!.replaceAll('\\', '/'), blob.stdout);
  }
  return unsafeSymlinks(links).map((b) => `${b.path} -> ${b.target}${b.reason === 'loop' ? ' (loop)' : ''}`);
}

/** True only while the worktree is still exactly this candidate: same HEAD and nothing uncommitted. */
export async function verifyCandidate(ws: Workspace, candidate: Candidate): Promise<boolean> {
  if (candidate.base !== ws.base) return false;
  if ((await headSha(ws.dir)) !== candidate.head) return false;
  return isClean(ws.dir);
}

/** Segments of a repo-relative path, or null when it is empty or escapes the repo (absolute, drive, UNC, `..`). */
function normalizeRel(p: string): string[] | null {
  const s = p.replaceAll('\\', '/');
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('\0')) return null;
  const out: string[] = [];
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (out.length === 0) return null; out.pop(); continue; }
    out.push(seg);
  }
  return out;
}

function segmentRegex(seg: string): string {
  return seg.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
}

/** Build a matcher for one allowed entry: a whole-segment prefix, or a glob (`*` one level, `**` any depth). */
function entryMatcher(entry: string): ((segs: string[]) => boolean) | null {
  const segs = normalizeRel(entry);
  if (!segs || segs.length === 0) return null;
  if (!segs.some((s) => s.includes('*'))) {
    return (path) => path.length >= segs.length && segs.every((s, i) => path[i] === s);
  }
  let re = '^';
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === '**') re += last ? '[\\s\\S]*' : '(?:[^/]+/)*';
    else re += segmentRegex(seg) + (last ? '' : '/');
  });
  re += segs[segs.length - 1] === '**' ? '$' : '(?:/[\\s\\S]*)?$';
  const rx = new RegExp(re);
  return (path) => rx.test(path.join('/'));
}

/**
 * Changed paths that fall outside the slice's allowed paths. Exact-case comparison; paths escaping the
 * repo and anything inside `.git` are always violations. Returns the offending paths as given.
 */
export function scopeViolations(changedPaths: string[], allowedPaths: string[]): string[] {
  const matchers = allowedPaths.map(entryMatcher).filter((m): m is (segs: string[]) => boolean => m !== null);
  return changedPaths.filter((p) => {
    const segs = normalizeRel(p);
    if (!segs || segs.length === 0) return true;
    if (segs.some((s) => s.toLowerCase() === '.git')) return true;
    return !matchers.some((m) => m(segs));
  });
}
