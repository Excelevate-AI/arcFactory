// Read-only repository walk and file reads for the lens. Nothing here writes, spawns a process or follows a symbolic link; repository
// content is read as text and never executed.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cmp } from './text.ts';
import type { Lang } from './types.ts';

/** Directories never entered: dependencies, build output, caches, the repository's own metadata and arcFactory's own directories. */
export const SKIPPED_DIRS: readonly string[] = [
  '.git', 'node_modules', 'dist', 'build', 'vendor', '.arcfactory', '.arcfactory-state', 'target', '.venv', 'venv', '__pycache__', '.tox',
  '.mypy_cache', '.pytest_cache', '.gradle', 'obj',
];

export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_MAX_VISITED = 50_000;
export const DEFAULT_MAX_DEPTH = 40;

const TS_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;

export function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i).toLowerCase();
}

export function langOf(path: string): Lang | null {
  const e = extOf(path);
  if ((TS_EXT as readonly string[]).includes(e)) return 'ts';
  return e === '.py' ? 'py' : null;
}

/** Minified or bundled output: skipped by name (they are also usually over the size cap). */
export const isGeneratedName = (path: string): boolean => /\.(?:min|bundle)\.(?:[cm]?js)$/i.test(path);

/** Source languages we recognise by extension and do NOT index. Anything else (json, md, yml, images) is not counted as source. */
const OTHER: ReadonlyArray<{ language: string; ext: readonly string[] }> = [
  { language: 'C', ext: ['.c', '.h'] }, { language: 'C#', ext: ['.cs'] }, { language: 'C++', ext: ['.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx'] },
  { language: 'Dart', ext: ['.dart'] }, { language: 'Elixir', ext: ['.ex', '.exs'] }, { language: 'Go', ext: ['.go'] }, { language: 'Haskell', ext: ['.hs'] },
  { language: 'Java', ext: ['.java'] }, { language: 'Kotlin', ext: ['.kt', '.kts'] }, { language: 'Lua', ext: ['.lua'] },
  { language: 'Objective-C', ext: ['.m', '.mm'] }, { language: 'Perl', ext: ['.pl', '.pm'] }, { language: 'PHP', ext: ['.php'] },
  { language: 'PowerShell', ext: ['.ps1', '.psm1'] }, { language: 'Python stubs', ext: ['.pyi'] }, { language: 'R', ext: ['.r'] },
  { language: 'Ruby', ext: ['.rb'] }, { language: 'Rust', ext: ['.rs'] }, { language: 'Scala', ext: ['.scala'] }, { language: 'Shell', ext: ['.sh', '.bash', '.zsh'] },
  { language: 'Svelte', ext: ['.svelte'] }, { language: 'Swift', ext: ['.swift'] }, { language: 'Vue', ext: ['.vue'] }, { language: 'Zig', ext: ['.zig'] },
];
const OTHER_BY_EXT = new Map(OTHER.flatMap((o) => o.ext.map((e) => [e, o.language] as const)));

export const otherLanguageOf = (path: string): string | null => OTHER_BY_EXT.get(extOf(path)) ?? null;

export interface WalkedFile { path: string; bytes: number }

export interface Walk {
  /** Regular files only, repo-relative with `/`, sorted by code unit. Symbolic links are not in it. */
  files: WalkedFile[];
  /** Names of the skipped directories that were actually met, sorted. */
  skippedDirs: string[];
  symlinks: number;
  unreadableDirs: number;
  truncated: boolean;
}

export interface WalkLimits { maxVisited?: number; maxDepth?: number }

/** Capped, deterministic walk. Symbolic links (to files or to directories) are counted and never entered, listed or read. */
export function walkRepo(root: string, limits: WalkLimits = {}): Walk {
  const maxVisited = limits.maxVisited ?? DEFAULT_MAX_VISITED;
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const out: Walk = { files: [], skippedDirs: [], symlinks: 0, unreadableDirs: 0, truncated: false };
  const skipped = new Set<string>();
  const stack: Array<{ rel: string; depth: number }> = [{ rel: '', depth: 0 }];
  while (stack.length > 0) {
    const { rel, depth } = stack.pop()!;
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { out.unreadableDirs++; continue; }
    entries.sort((a, b) => cmp(a.name, b.name));
    const dirs: Array<{ rel: string; depth: number }> = [];
    for (const e of entries) {
      const path = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isSymbolicLink()) { out.symlinks++; continue; }
      if (e.isDirectory()) {
        if (SKIPPED_DIRS.includes(e.name)) { skipped.add(e.name); continue; }
        if (depth + 1 > maxDepth) { out.truncated = true; continue; }
        dirs.push({ rel: path, depth: depth + 1 });
        continue;
      }
      if (!e.isFile()) continue;
      if (out.files.length >= maxVisited) { out.truncated = true; continue; }
      let bytes = 0;
      try { bytes = lstatSync(join(root, path)).size; } catch { /* vanished: counted with size 0, the read reports it */ }
      out.files.push({ path, bytes });
    }
    for (const d of dirs.reverse()) stack.push(d);
  }
  out.files.sort((a, b) => cmp(a.path, b.path));
  out.skippedDirs = [...skipped].sort(cmp);
  return out;
}

export type ReadResult =
  | { kind: 'text'; text: string }
  | { kind: 'oversize' }
  | { kind: 'binary' }
  | { kind: 'unreadable' };

/**
 * One regular file, as text: BOM removed, CRLF and lone CR folded to LF. A symbolic link, a non-file, an oversize file, a file with a NUL byte
 * (binary, and also UTF-16 text) and a file that changed while it was read are refused, not indexed.
 */
export function readSource(root: string, rel: string, maxBytes: number): ReadResult {
  const abs = join(root, ...rel.split('/'));
  try {
    const before = lstatSync(abs);
    if (!before.isFile()) return { kind: 'unreadable' };
    if (before.size > maxBytes) return { kind: 'oversize' };
    const buf = readFileSync(abs);
    const after = lstatSync(abs);
    if (!after.isFile() || after.size !== before.size) return { kind: 'unreadable' };
    if (buf.length > maxBytes) return { kind: 'oversize' };
    if (buf.includes(0)) return { kind: 'binary' };
    let text = buf.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { kind: 'text', text: text.replace(/\r\n?/g, '\n') };
  } catch {
    return { kind: 'unreadable' };
  }
}
