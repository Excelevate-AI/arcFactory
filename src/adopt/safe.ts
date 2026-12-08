import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { escapeControl } from '../packet/index.ts';

// Everything in this file treats repository content as untrusted data: it is read, never executed, never followed out of the repo.

const ANSI = [
  // OSC ... BEL or ST
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g,
  // CSI ... final byte
  /\u001b\[[0-?]*[ -/]*[@-~]/g,
  // any other two-character escape
  /\u001b[@-Z\\-_]/g,
] as const;

/** Text from a repository that is about to reach a human: ANSI sequences removed, every other control character made visible. */
export function cleanText(text: string): string {
  let t = text;
  for (const re of ANSI) t = t.replace(re, '');
  return escapeControl(t);
}

/** `cleanText` on every string (keys and values) of a JSON-like value. Returns a copy. Keys are kept as own data properties, never assigned. */
export function scrubDeep(v: unknown): unknown {
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) return v.map(scrubDeep);
  if (typeof v === 'object' && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) Object.defineProperty(out, cleanText(k), { value: scrubDeep(val), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}

/** Directories never walked: dependencies, build output, caches and the repository's own metadata. */
export const SKIPPED_DIRS: readonly string[] = ['.git', 'node_modules', 'vendor', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', 'obj'];

export interface WalkedFile { path: string; size: number }
export interface Walk {
  /** Repo-relative, forward-slash paths, sorted. */
  files: WalkedFile[];
  skippedDirs: string[];
  symlinksSkipped: number;
  /** True when the file cap or the depth cap stopped the walk: every count is then a lower bound. */
  truncated: boolean;
  unreadableDirs: number;
}

export interface WalkLimits { maxFiles?: number; maxDepth?: number }

/** Capped, deterministic walk. Symlinks (to files or directories) are counted and never entered or listed. */
export function walkRepo(root: string, limits: WalkLimits = {}): Walk {
  const maxFiles = limits.maxFiles ?? 20_000;
  const maxDepth = limits.maxDepth ?? 24;
  const out: Walk = { files: [], skippedDirs: [], symlinksSkipped: 0, truncated: false, unreadableDirs: 0 };
  const skipped = new Set<string>();
  const stack: { rel: string; depth: number }[] = [{ rel: '', depth: 0 }];
  while (stack.length > 0) {
    const { rel, depth } = stack.pop()!;
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { out.unreadableDirs++; continue; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const dirs: { rel: string; depth: number }[] = [];
    for (const e of entries) {
      const path = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isSymbolicLink()) { out.symlinksSkipped++; continue; }
      if (e.isDirectory()) {
        if (SKIPPED_DIRS.includes(e.name)) { skipped.add(e.name); continue; }
        if (depth + 1 > maxDepth) { out.truncated = true; continue; }
        dirs.push({ rel: path, depth: depth + 1 });
        continue;
      }
      if (!e.isFile()) continue;
      if (out.files.length >= maxFiles) { out.truncated = true; continue; }
      let size = 0;
      try { size = lstatSync(join(root, path)).size; } catch { /* vanished: counted with size 0 */ }
      out.files.push({ path, size });
    }
    // Reverse so the stack pops directories in name order.
    for (const d of dirs.reverse()) stack.push(d);
  }
  out.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  out.skippedDirs = [...skipped];
  return out;
}

export type ReadOutcome =
  | { kind: 'text'; text: string }
  | { kind: 'absent' }
  | { kind: 'symlink' }
  | { kind: 'not_file' }
  | { kind: 'too_large'; bytes: number }
  | { kind: 'binary' }
  | { kind: 'unreadable'; reason: string };

/** Read one regular file of the repository, at most `maxBytes`. A symlink, a directory, an oversize file and binary content are refused, not read. */
export function readCapped(root: string, rel: string, maxBytes: number): ReadOutcome {
  const path = join(root, ...rel.split('/'));
  let st;
  try { st = lstatSync(path); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'unreadable', reason: cleanText(code ?? 'error') };
  }
  if (st.isSymbolicLink()) return { kind: 'symlink' };
  if (!st.isFile()) return { kind: 'not_file' };
  if (st.size > maxBytes) return { kind: 'too_large', bytes: st.size };
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(Math.min(st.size, maxBytes));
    const n = readSync(fd, buf, 0, buf.length, 0);
    const data = buf.subarray(0, n);
    if (data.includes(0)) return { kind: 'binary' };
    return { kind: 'text', text: data.toString('utf8') };
  } catch (e) {
    return { kind: 'unreadable', reason: cleanText((e as NodeJS.ErrnoException).code ?? 'error') };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
