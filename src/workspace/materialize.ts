import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Result, ok, fail } from '../domain/result.ts';
import type { Sha } from '../domain/types.ts';
import { BLOB_HEADER, isCommitId, TREE_ENTRY } from '../domain/commit.ts';
import { digestOf, sha256Hex } from '../domain/digest.ts';
import { gitRun, isInside, removeWorkspace, restrictWorktree } from './index.ts';

export interface Materialized {
  repoRoot: string;
  dir: string;
  head: Sha;
  files: number;
  /** Digest of every file, link and executable bit written. Recomputed by `verifyMaterialized`. */
  treeDigest: string;
}

export interface MaterializeOptions {
  repoRoot: string;
  head: Sha;
  /** Must not exist yet or be empty, and lie outside the repository and the private state dir. */
  dir: string;
  stateDir?: string;
}

/** Segments of a repo-relative path, or null when it is empty, absolute, drive-qualified, or contains `.`/`..`/`.git`. */
/** Longest repo-relative path, and longest single name, a candidate may carry (POSIX PATH_MAX is 4096; NTFS names are 255). */
const MAX_TREE_PATH = 4000;
const MAX_COMPONENT = 255;

function cleanSegments(p: string): string[] | null {
  if (p.includes('\0') || p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return null;
  const segs = p.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\') || s.toLowerCase() === '.git')) return null;
  return segs;
}

/**
 * Where a symlink target lands relative to the repo root. Null when the target is absolute or escapes the root; those can
 * never be part of a checked or reviewed candidate (AF-013, D18). `linkPath` is the repo-relative path of the link itself.
 */
export function symlinkEscapes(linkPath: string, target: string): boolean {
  const t = target.replaceAll('\\', '/');
  if (t === '' || t.startsWith('/') || /^[A-Za-z]:/.test(t) || t.includes('\0')) return true;
  const out = linkPath.replaceAll('\\', '/').split('/').slice(0, -1);
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (out.length === 0) return true; out.pop(); continue; }
    out.push(seg);
  }
  return false;
}

/** Most links one resolution may follow before it is called a loop (POSIX `SYMLOOP_MAX` is 40 on Linux). */
const MAX_LINK_HOPS = 40;

/**
 * Resolve every symlink of a tree for real, against the other links of that same tree, and return the ones that are unsafe.
 * `symlinkEscapes` looks at one link's text; that misses a chain (`d -> ..`, then `e -> d/../../../..`: lexically the second
 * stays inside, but once `d` is followed it climbs above the root). This walks each link's target segment by segment, replacing
 * any segment that is itself a link by that link's target (bounded hops, so a loop is refused), and flags a link when the final
 * resolution leaves the root, is absolute, or loops. A target that merely does not exist is allowed (a dangling link in the
 * repository is the repository's own business; it cannot read anything). `links` maps repo-relative path -> link text.
 */
export function unsafeSymlinks(links: ReadonlyMap<string, string>): Array<{ path: string; target: string; reason: 'escapes' | 'loop' }> {
  const table = new Map<string, string>();
  for (const [p, t] of links) table.set(p.replaceAll('\\', '/'), t);
  const bad: Array<{ path: string; target: string; reason: 'escapes' | 'loop' }> = [];
  for (const [path, target] of table) {
    const verdict = resolveLink(table, path, target);
    if (verdict !== 'inside') bad.push({ path, target, reason: verdict });
  }
  return bad;
}

function resolveLink(table: ReadonlyMap<string, string>, linkPath: string, target: string): 'inside' | 'escapes' | 'loop' {
  const first = target.replaceAll('\\', '/');
  if (first === '' || first.startsWith('/') || /^[A-Za-z]:/.test(first) || first.includes('\0')) return 'escapes';
  const cur = linkPath.split('/').slice(0, -1);
  const pending = first.split('/').reverse(); // next segment last, so pop() takes it
  let hops = 1;
  while (pending.length > 0) {
    const seg = pending.pop()!;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (cur.length === 0) return 'escapes'; cur.pop(); continue; }
    cur.push(seg);
    const t = table.get(cur.join('/'));
    if (t === undefined) continue;
    if (++hops > MAX_LINK_HOPS) return 'loop';
    const tt = t.replaceAll('\\', '/');
    if (tt === '' || tt.startsWith('/') || /^[A-Za-z]:/.test(tt) || tt.includes('\0')) return 'escapes';
    cur.pop(); // relative targets resolve from the link's directory
    for (const s of tt.split('/').reverse()) pending.push(s);
  }
  return 'inside';
}

/** Minimal incremental reader over a `git cat-file --batch` stdout stream. */
class BatchReader {
  private buf = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private ended = false;
  constructor(stream: NodeJS.ReadableStream) {
    stream.on('data', (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.wake(); });
    stream.on('end', () => { this.ended = true; this.wake(); });
    stream.on('error', () => { this.ended = true; this.wake(); });
  }
  private wake(): void { const w = this.waiter; this.waiter = null; w?.(); }
  private async more(): Promise<boolean> {
    if (this.ended) return false;
    await new Promise<void>((r) => { this.waiter = r; });
    return true;
  }
  async line(): Promise<string | null> {
    for (;;) {
      const i = this.buf.indexOf(0x0a);
      if (i >= 0) { const s = this.buf.subarray(0, i).toString('utf8'); this.buf = this.buf.subarray(i + 1); return s; }
      if (!(await this.more())) return null;
    }
  }
  async bytes(n: number): Promise<Buffer | null> {
    while (this.buf.length < n + 1) if (!(await this.more())) return null;
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n + 1); // the trailing LF git prints after each object
    return out;
  }
}

/** Environment that keeps user/system git configuration (filters, hooks, attributes) out of the picture. */
function pristineGitEnv(): Record<string, string> {
  return { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

/**
 * Write exactly the bytes committed at `head` into `dir`, with no git filter, attribute, hook or working-tree state
 * involved: each blob is read raw from the object store and written as is. Nothing from the maker's worktree (ignored or
 * untracked files, a clean/smudge filter, worktree config) can reach it. Symlinks that point outside the tree are refused,
 * and no file is ever written below a symlink. Submodules become empty directories, as git does. D1a, D1b.
 *
 * `dir` is a detached, ref-restricted git worktree (so checks and the checker still find a git repository there) created with
 * `--no-checkout`: git itself never writes a file into it. Compare it with `verifyMaterialized`; never with `git status`, which
 * would run the very filters this avoids.
 */
export async function materializeHead(opts: MaterializeOptions): Promise<Result<Materialized>> {
  const { repoRoot, head, dir } = opts;
  if (!isCommitId(head)) return fail(`not a commit id: ${head}`);
  if (isInside(repoRoot, dir)) return fail(`materialized dir must be outside the repository: ${dir}`);
  if (opts.stateDir && isInside(opts.stateDir, dir)) return fail(`materialized dir must be outside the private state dir: ${dir}`);
  if (existsSync(dir) && readdirSync(dir).length > 0) return fail(`materialized dir exists and is not empty: ${dir}`);

  const env = pristineGitEnv();
  const tree = await gitRun(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', `${head}^{commit}`], env);
  if (tree.code !== 0) return fail(`git ls-tree failed: ${tree.stderr.trim()}`);
  const entries: Array<{ mode: string; sha: string; path: string; segs: string[] }> = [];
  for (const rec of tree.stdout.split('\0').filter(Boolean)) {
    const m = TREE_ENTRY.exec(rec);
    if (!m) return fail(`unreadable tree entry: ${JSON.stringify(rec)}`);
    const segs = cleanSegments(m[4]!);
    if (!segs) return fail(`candidate tree has an unsafe path: ${JSON.stringify(m[4])}`);
    // Refused before any file is written: filesystems differ in how they fail on a pathological path (Windows can spin for a very long time).
    if (m[4]!.length > MAX_TREE_PATH || segs.some((s) => Buffer.byteLength(s) > MAX_COMPONENT)) return fail(`candidate tree has a path too long to write (${m[4]!.length} characters; limit ${MAX_TREE_PATH}, ${MAX_COMPONENT} per name): ${JSON.stringify(m[4]!.slice(0, 80))}...`);
    entries.push({ mode: m[1]!, sha: m[3]!, path: m[4]!, segs });
  }
  const links = new Set(entries.filter((e) => e.mode === '120000').map((e) => e.path));
  for (const e of entries) {
    for (let i = 1; i < e.segs.length; i++) {
      if (links.has(e.segs.slice(0, i).join('/'))) return fail(`candidate tree writes ${e.path} below the symlink ${e.segs.slice(0, i).join('/')}`);
    }
  }

  const add = await gitRun(repoRoot, ['-c', `core.hooksPath=${nullDevice()}`, 'worktree', 'add', '--detach', '--no-checkout', dir, head], env);
  if (add.code !== 0) { await removeWorkspace(wsOf(repoRoot, dir, head)); return fail(`git worktree add failed: ${add.stderr.trim()}`); }
  const undo = async (): Promise<void> => { cleanup(); await removeWorkspace(wsOf(repoRoot, dir, head)); };
  const child = spawn('git', ['cat-file', '--batch'], { cwd: repoRoot, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const reader = new BatchReader(child.stdout);
  child.stdin.on('error', () => { /* surfaced as a short read below */ });
  function cleanup(): void { try { child.stdin.end(); child.kill(); } catch { /* gone */ } }
  try {
    let files = 0;
    const deferred: Array<{ path: string; target: string }> = [];
    for (const e of entries) {
      const dest = join(dir, ...e.segs);
      if (e.mode === '160000') { mkdirSync(dest, { recursive: true }); continue; }
      child.stdin.write(`${e.sha}\n`);
      const hdr = await reader.line();
      const hm = hdr === null ? null : BLOB_HEADER.exec(hdr);
      if (!hm) { await undo(); return fail(`could not read blob ${e.sha} for ${e.path}: ${hdr ?? 'git closed'}`); }
      const body = await reader.bytes(Number(hm[2]));
      if (!body) { await undo(); return fail(`short read for ${e.path}`); }
      if (e.mode === '120000') {
        const target = body.toString('utf8');
        if (symlinkEscapes(e.path, target)) { await undo(); return fail(`symlink ${e.path} points outside the repository: ${target}`); }
        deferred.push({ path: e.path, target });
        continue;
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, body);
      if (e.mode === '100755') { try { chmodSync(dest, 0o755); } catch { /* not supported on this filesystem */ } }
      files++;
    }
    cleanup();
    const chained = unsafeSymlinks(new Map(deferred.map((l) => [l.path, l.target])));
    if (chained.length > 0) { await undo(); return fail(`symlink ${chained[0]!.path} ${chained[0]!.reason === 'loop' ? 'loops' : 'resolves outside the repository'} once the links it passes through are followed: ${chained.map((c) => `${c.path} -> ${c.target}`).join(', ')}`); }
    for (const l of deferred) {
      const dest = join(dir, ...l.path.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      // Where symlinks cannot be created (Windows without the privilege) git itself writes the link text as a file.
      try { symlinkSync(l.target, dest); } catch { writeFileSync(dest, l.target); }
      files++;
    }
    // Index only, so `git diff`/`git show` work for a reader; no file is touched and no filter runs.
    const idx = await gitRun(dir, ['-c', `core.hooksPath=${nullDevice()}`, 'read-tree', head], env);
    if (idx.code !== 0) { await undo(); return fail(`git read-tree failed: ${idx.stderr.trim()}`); }
    const locked = await restrictWorktree(wsOf(repoRoot, dir, head));
    if (!locked.ok) { await undo(); return locked; }
    return ok({ repoRoot, dir, head, files, treeDigest: treeDigest(dir) });
  } catch (e) {
    await undo();
    return fail(`could not materialize ${head}: ${(e as Error).message}`);
  }
}

const wsOf = (repoRoot: string, dir: string, head: Sha) => ({ repoRoot, dir, base: head, branch: null });
const nullDevice = (): string => (process.platform === 'win32' ? 'NUL' : '/dev/null');

/** Digest of what is on disk below `dir` (the worktree's own `.git` file excluded): file bytes, exec bit, link targets, empty dirs. */
export function treeDigest(dir: string): string {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      if (rel === '' && name === '.git') continue;
      const p = join(abs, name);
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out.push(`l ${r} ${readlinkSync(p)}`);
      else if (st.isDirectory()) { const before = out.length; walk(p, r); if (out.length === before) out.push(`d ${r}`); }
      else out.push(`f ${r} ${process.platform === 'win32' ? '-' : (st.mode & 0o111) !== 0 ? 'x' : '-'} ${sha256Hex(readFileSync(p))}`);
    }
  };
  walk(dir, '');
  return digestOf(out);
}

/** True while `dir` is still exactly the head it was made from: same HEAD, same bytes. */
export async function verifyMaterialized(m: Materialized): Promise<boolean> {
  const head = await gitRun(m.dir, ['rev-parse', 'HEAD'], pristineGitEnv());
  if (head.code !== 0 || head.stdout.trim() !== m.head) return false;
  try { return treeDigest(m.dir) === m.treeDigest; } catch { return false; }
}

/** Remove a materialized worktree and its registration. Idempotent. */
export async function removeMaterialized(repoRoot: string, dir: string, opts: { attempts?: number } = {}): Promise<Result<true>> {
  return removeWorkspace({ repoRoot, dir, base: '', branch: null }, opts);
}
