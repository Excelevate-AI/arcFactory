// Questions over an index: find, users, blast, route, and the slice neighbourhood. Pure: an index in, plain data out. Every answer that rests on
// a name or on an import that could mean several things says so with a candidate list; nothing here chooses between candidates.
import { confinePath, looksLikePath } from './paths.ts';
import { defKey, lookupExport } from './resolve.ts';
import type { Def } from './resolve.ts';
import { inScope } from './scope.ts';
import { cmp } from './text.ts';
import type { FileRec, ImportKind, LensIndex } from './types.ts';
import { langOf, otherLanguageOf } from './walk.ts';

export interface Graph {
  index: LensIndex;
  byPath: Map<string, FileRec>;
  /** file to the files it imports (resolved to exactly one file), sorted. */
  forward: Map<string, string[]>;
  /** file to the files that import it, sorted. */
  reverse: Map<string, string[]>;
  defsByName: Map<string, Def[]>;
}

export function buildGraph(index: LensIndex): Graph {
  const byPath = new Map(index.files.map((f) => [f.path, f] as const));
  const fwd = new Map<string, Set<string>>();
  const rev = new Map<string, Set<string>>();
  const defsByName = new Map<string, Def[]>();
  for (const f of index.files) {
    for (const s of f.symbols) {
      const list = defsByName.get(s.name) ?? [];
      list.push({ path: f.path, name: s.name, kind: s.kind, line: s.line });
      defsByName.set(s.name, list);
    }
    for (const i of f.imports) {
      if (i.res !== 'file') continue;
      for (const t of i.to) {
        if (t === f.path) continue;
        if (!fwd.has(f.path)) fwd.set(f.path, new Set());
        fwd.get(f.path)!.add(t);
        if (!rev.has(t)) rev.set(t, new Set());
        rev.get(t)!.add(f.path);
      }
    }
  }
  const sorted = (m: Map<string, Set<string>>): Map<string, string[]> => new Map([...m].map(([k, v]) => [k, [...v].sort(cmp)] as const));
  for (const list of defsByName.values()) list.sort((a, b) => cmp(defKey(a), defKey(b)));
  return { index, byPath, forward: sorted(fwd), reverse: sorted(rev), defsByName };
}

// ---- find ------------------------------------------------------------------------------------------------------------------------

export interface FindResult {
  query: string;
  files: Array<{ path: string; language: string; symbols: number }>;
  symbols: Def[];
  /** Case-insensitive substring matches, only when nothing matched exactly. */
  similar: Def[];
  refused?: string;
}

const LANG_NAME = { ts: 'TypeScript/JavaScript', py: 'Python' } as const;

export function find(g: Graph, query: string, opts: { root?: string; limit?: number } = {}): FindResult {
  const limit = opts.limit ?? 50;
  const out: FindResult = { query, files: [], symbols: [], similar: [] };
  let pathForm: string | null = null;
  if (looksLikePath(query)) {
    const c = confinePath(query, opts.root);
    if (!c.ok) return { ...out, refused: c.reason };
    pathForm = c.rel;
  }
  const needle = pathForm ?? query;
  out.files = g.index.files
    .filter((f) => f.path === needle || f.path.endsWith(`/${needle}`) || f.path.slice(f.path.lastIndexOf('/') + 1) === needle)
    .map((f) => ({ path: f.path, language: LANG_NAME[f.lang], symbols: f.symbols.length }))
    .slice(0, limit);
  out.symbols = (g.defsByName.get(query) ?? []).slice(0, limit);
  if (out.files.length === 0 && out.symbols.length === 0 && pathForm === null) {
    const low = query.toLowerCase();
    out.similar = [...g.defsByName.values()].flat().filter((d) => d.name.toLowerCase().includes(low)).sort((a, b) => cmp(defKey(a), defKey(b))).slice(0, 10);
  }
  return out;
}

// ---- targets (users, blast, route) ---------------------------------------------------------------------------------------------------

export type Target =
  | { kind: 'file'; path: string }
  | { kind: 'symbol'; def: Def }
  | { kind: 'ambiguous'; candidates: Array<{ kind: 'file'; path: string } | { kind: 'symbol'; def: Def }> }
  | { kind: 'none'; reason: string }
  | { kind: 'refused'; reason: string };

const notIndexed = (path: string): string => {
  const other = otherLanguageOf(path);
  return other ? `${path} is ${other} source: that language is not indexed, so the lens has no graph for it` : `${path} is not in the index`;
};

/** What a user-supplied name means: a file path (exact, or by whole-segment suffix), `path#symbol`, or a symbol name. Several matches are `ambiguous`. */
export function resolveTarget(g: Graph, arg: string, opts: { root?: string; want?: 'file' | 'any' } = {}): Target {
  const hash = arg.indexOf('#');
  if (hash > 0 && opts.want !== 'file') {
    const c = confinePath(arg.slice(0, hash), opts.root);
    if (!c.ok) return { kind: 'refused', reason: c.reason };
    const name = arg.slice(hash + 1);
    const f = g.byPath.get(c.rel);
    if (!f) return { kind: 'none', reason: notIndexed(c.rel) };
    const s = f.symbols.find((x) => x.name === name);
    return s ? { kind: 'symbol', def: { path: f.path, name: s.name, kind: s.kind, line: s.line } } : { kind: 'none', reason: `${f.path} has no top-level symbol named ${name}` };
  }
  if (looksLikePath(arg)) {
    const c = confinePath(arg, opts.root);
    if (!c.ok) return { kind: 'refused', reason: c.reason };
    if (g.byPath.has(c.rel)) return { kind: 'file', path: c.rel };
    const suffix = g.index.files.filter((f) => f.path.endsWith(`/${c.rel}`));
    if (suffix.length === 1) return { kind: 'file', path: suffix[0]!.path };
    if (suffix.length > 1) return { kind: 'ambiguous', candidates: suffix.map((f) => ({ kind: 'file' as const, path: f.path })) };
    return { kind: 'none', reason: notIndexed(c.rel) };
  }
  const files = g.index.files.filter((f) => f.path === arg || f.path.slice(f.path.lastIndexOf('/') + 1) === arg);
  const defs = opts.want === 'file' ? [] : (g.defsByName.get(arg) ?? []);
  const all: Array<{ kind: 'file'; path: string } | { kind: 'symbol'; def: Def }> = [...files.map((f) => ({ kind: 'file' as const, path: f.path })), ...defs.map((def) => ({ kind: 'symbol' as const, def }))];
  if (all.length === 1) return all[0]!;
  if (all.length > 1) return { kind: 'ambiguous', candidates: all };
  return { kind: 'none', reason: langOf(arg) === null && otherLanguageOf(arg) !== null ? notIndexed(arg) : `no file or top-level symbol named ${arg} is in the index` };
}

// ---- users -----------------------------------------------------------------------------------------------------------------------

export interface Importer { path: string; line: number; spec: string; kind: ImportKind; typeOnly?: true; names?: string[] }
export interface UsersResult {
  target: { kind: 'file'; path: string } | { kind: 'symbol'; def: Def };
  importers: Importer[];
  callers: Array<{ path: string; name: string; lines: number[] }>;
  /** Imports that name this file among several candidates. They may be users; none is claimed. */
  maybe: Importer[];
  total: { importers: number; callers: number; maybe: number };
  truncated: boolean;
}

export function users(g: Graph, target: { kind: 'file'; path: string } | { kind: 'symbol'; def: Def }, opts: { limit?: number } = {}): UsersResult {
  const limit = opts.limit ?? 100;
  const importers: Importer[] = [];
  const maybe: Importer[] = [];
  const callers: UsersResult['callers'] = [];
  const ctx = { byPath: g.byPath };
  const targetFile = target.kind === 'file' ? target.path : target.def.path;
  const key = target.kind === 'symbol' ? defKey(target.def) : null;
  for (const f of g.index.files) {
    for (const i of f.imports) {
      if (i.res === 'ambiguous' && i.candidates?.includes(targetFile) && target.kind === 'file') {
        maybe.push({ path: f.path, line: i.line, spec: i.spec, kind: i.kind, ...(i.typeOnly ? { typeOnly: true as const } : {}) });
        continue;
      }
      if (i.res !== 'file' || f.path === targetFile && target.kind === 'file') continue;
      if (target.kind === 'file') {
        if (i.to.includes(targetFile)) importers.push({ path: f.path, line: i.line, spec: i.spec, kind: i.kind, ...(i.typeOnly ? { typeOnly: true as const } : {}), ...(i.bindings.length ? { names: i.bindings.map((b) => b.imported) } : {}) });
        continue;
      }
      const names = new Set<string>();
      for (const b of i.bindings) {
        if (b.imported === '*') continue;
        for (const t of i.to) if (lookupExport(ctx, t, b.imported).some((d) => defKey(d) === key)) names.add(b.local === b.imported ? b.imported : `${b.imported} as ${b.local}`);
      }
      for (const r of i.reexports ?? []) {
        if (r.imported === '*') continue;
        for (const t of i.to) if (lookupExport(ctx, t, r.imported).some((d) => defKey(d) === key)) names.add(`re-export ${r.imported}`);
      }
      if (names.size > 0) importers.push({ path: f.path, line: i.line, spec: i.spec, kind: i.kind, ...(i.typeOnly ? { typeOnly: true as const } : {}), names: [...names].sort(cmp) });
    }
    if (key !== null) for (const c of f.calls) if (c.to === key) callers.push({ path: f.path, name: c.qual ? `${c.qual}.${c.name}` : c.name, lines: c.lines });
  }
  const byImporter = (a: Importer, b: Importer): number => cmp(a.path, b.path) || a.line - b.line;
  importers.sort(byImporter);
  maybe.sort(byImporter);
  callers.sort((a, b) => cmp(a.path, b.path) || cmp(a.name, b.name));
  const total = { importers: importers.length, callers: callers.length, maybe: maybe.length };
  return {
    target, importers: importers.slice(0, limit), callers: callers.slice(0, limit), maybe: maybe.slice(0, limit), total,
    truncated: total.importers > limit || total.callers > limit || total.maybe > limit,
  };
}

// ---- blast -----------------------------------------------------------------------------------------------------------------------

export interface BlastResult {
  root: string;
  /** Files that import `root` directly (depth 1), then the files that import those (depth 2), and so on. */
  levels: Array<{ depth: number; count: number; files: string[] }>;
  total: number;
  listed: number;
  truncated: boolean;
  /** The depth limit stopped the search while files remained to expand. */
  depthLimited: boolean;
  /** Imports elsewhere that could mean any of several files including one reached here. They may add importers; none is counted. */
  ambiguousMayAdd: number;
}

export function blast(g: Graph, root: string, opts: { depth?: number; limit?: number } = {}): BlastResult {
  const maxDepth = opts.depth ?? 8;
  const limit = opts.limit ?? 100;
  const seen = new Set<string>([root]);
  const levels: BlastResult['levels'] = [];
  let frontier = [root];
  let depthLimited = false;
  for (let d = 1; frontier.length > 0; d++) {
    const next = new Set<string>();
    for (const f of frontier) for (const imp of g.reverse.get(f) ?? []) if (!seen.has(imp)) next.add(imp);
    if (next.size === 0) break;
    if (d > maxDepth) { depthLimited = true; break; }
    const files = [...next].sort(cmp);
    for (const f of files) seen.add(f);
    levels.push({ depth: d, count: files.length, files });
    frontier = files;
  }
  const total = levels.reduce((n, l) => n + l.count, 0);
  let budget = limit;
  const capped = levels.map((l) => { const files = l.files.slice(0, Math.max(0, budget)); budget -= files.length; return { ...l, files }; });
  const reached = new Set(seen);
  let ambiguousMayAdd = 0;
  for (const f of g.index.files) for (const i of f.imports) if (i.res === 'ambiguous' && i.candidates?.some((c) => reached.has(c))) ambiguousMayAdd++;
  const listed = capped.reduce((n, l) => n + l.files.length, 0);
  return { root, levels: capped, total, listed, truncated: listed < total, depthLimited, ambiguousMayAdd };
}

// ---- route -----------------------------------------------------------------------------------------------------------------------

export interface RouteResult {
  from: string;
  to: string;
  found: boolean;
  /** `forward`: `from` imports its way to `to`. `reverse`: no such route, but `to` imports its way to `from`. */
  direction?: 'forward' | 'reverse';
  path: string[];
  hops: Array<{ from: string; to: string; line: number; spec: string }>;
}

function shortest(g: Graph, a: string, b: string): string[] | null {
  if (a === b) return [a];
  const parent = new Map<string, string>([[a, '']]);
  let frontier = [a];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const t of g.forward.get(f) ?? []) {
        if (parent.has(t)) continue;
        parent.set(t, f);
        if (t === b) {
          const path = [b];
          for (let c = f; c !== ''; c = parent.get(c)!) path.push(c);
          return path.reverse();
        }
        next.push(t);
      }
    }
    frontier = next;
  }
  return null;
}

export function route(g: Graph, a: string, b: string): RouteResult {
  const hopsOf = (p: string[]): RouteResult['hops'] => p.slice(1).map((to, i) => {
    const from = p[i]!;
    const rec = g.byPath.get(from)!.imports.find((x) => x.res === 'file' && x.to.includes(to))!;
    return { from, to, line: rec.line, spec: rec.spec };
  });
  const fwd = shortest(g, a, b);
  if (fwd) return { from: a, to: b, found: true, direction: 'forward', path: fwd, hops: hopsOf(fwd) };
  const rev = shortest(g, b, a);
  if (rev) return { from: a, to: b, found: true, direction: 'reverse', path: rev, hops: hopsOf(rev) };
  return { from: a, to: b, found: false, path: [], hops: [] };
}

// ---- coverage --------------------------------------------------------------------------------------------------------------------

export interface CoverageSummary {
  filesIndexed: number;
  indexed: Array<{ language: string; files: number }>;
  notIndexed: Array<{ language: string; files: number }>;
  skipped: { oversize: number; binary: number; unreadable: number; generated: number; symlinks: number; unreadableDirs: number; dirs: string[]; truncated: boolean };
  imports: LensIndex['coverage']['imports'];
  calls: LensIndex['coverage']['calls'];
}

export function coverageOf(index: LensIndex): CoverageSummary {
  const c = index.coverage;
  return {
    filesIndexed: index.files.length, indexed: c.indexed, notIndexed: c.notIndexed.map((x) => ({ language: x.language, files: x.files })),
    skipped: {
      oversize: c.skipped.oversize.count, binary: c.skipped.binary.count, unreadable: c.skipped.unreadable.count, generated: c.skipped.generated.count,
      symlinks: c.skipped.symlinks, unreadableDirs: c.skipped.unreadableDirs, dirs: c.skipped.dirs, truncated: c.skipped.truncated,
    },
    imports: c.imports, calls: c.calls,
  };
}

// ---- slice neighbourhood (for the pack) ---------------------------------------------------------------------------------------------

export type Neighbourhood = { state: 'ok'; source: string; text: string; scopeFiles: number } | { state: 'empty'; reason: string };

const PER_LIST = 5;
const MAX_FILES = 12;

/**
 * Advisory context for a slice: for the indexed files its declared scope covers, the files OUTSIDE the scope they import and the files outside it
 * that import them. Ranked by how many outside importers a scope file has. Capped; `full` lifts the caps. Deterministic.
 */
export function neighbourhood(g: Graph, scopeEntries: readonly string[], opts: { full?: boolean } = {}): Neighbourhood {
  const files = inScope(g.index.files.map((f) => f.path), scopeEntries);
  if (files.length === 0) return { state: 'empty', reason: 'no indexed file lies inside the declared scope' };
  const inside = new Set(files);
  const rows = files.map((p) => {
    const imports = (g.forward.get(p) ?? []).filter((x) => !inside.has(x));
    const importers = (g.reverse.get(p) ?? []).filter((x) => !inside.has(x));
    return { path: p, imports, importers };
  }).filter((r) => r.imports.length > 0 || r.importers.length > 0)
    .sort((a, b) => b.importers.length - a.importers.length || b.imports.length - a.imports.length || cmp(a.path, b.path));
  const cap = (xs: string[]): string => {
    const shown = opts.full ? xs : xs.slice(0, PER_LIST);
    return `${shown.join(', ')}${shown.length < xs.length ? `, and ${xs.length - shown.length} more` : ''}`;
  };
  const lines = [`scope covers ${files.length} indexed file${files.length === 1 ? '' : 's'}; edges inside the scope are left out`];
  const shown = opts.full ? rows : rows.slice(0, MAX_FILES);
  for (const r of shown) {
    lines.push(`${r.path}`);
    if (r.imports.length > 0) lines.push(`  imports (outside the scope): ${cap(r.imports)}`);
    if (r.importers.length > 0) lines.push(`  imported by (outside the scope): ${cap(r.importers)}`);
    lines.push(`  expand: arcfactory lens users ${r.path} | arcfactory lens blast ${r.path}`);
  }
  if (rows.length === 0) lines.push('no file in the scope imports, or is imported by, a file outside it (as far as the scan can see)');
  if (shown.length < rows.length) lines.push(`${rows.length - shown.length} more scope files have outside neighbours: arcfactory lens find <file>`);
  const c = g.index.coverage;
  lines.push(`coverage: ${g.index.files.length} files indexed${c.notIndexed.length ? `; not indexed: ${c.notIndexed.map((x) => `${x.language} ${x.files}`).join(', ')}` : ''}; ${c.imports.ambiguous + c.imports.missing} import${c.imports.ambiguous + c.imports.missing === 1 ? '' : 's'} could not be resolved to a file`);
  return { state: 'ok', source: `lens index ${g.index.indexHash.slice(0, 12)} (static scan, advisory)`, text: lines.join('\n'), scopeFiles: files.length };
}

// ---- survey hint ---------------------------------------------------------------------------------------------------------------------

export interface BlastHint { path: string; importers: number; transitive: number; indexedFiles: number }

export const HINT_MIN_IMPORTERS = 5;

/** For guard candidates (a directory ending in `/`, or one file): how many indexed files outside it import something inside it. Only paths at or over the threshold. */
export function blastHints(g: Graph, guardPaths: readonly string[], opts: { min?: number; max?: number } = {}): BlastHint[] {
  const min = opts.min ?? HINT_MIN_IMPORTERS;
  const out: BlastHint[] = [];
  for (const gp of guardPaths) {
    const inside = g.index.files.map((f) => f.path).filter((p) => (gp.endsWith('/') ? p.startsWith(gp) : p === gp));
    if (inside.length === 0) continue;
    const set = new Set(inside);
    const direct = new Set<string>();
    for (const p of inside) for (const imp of g.reverse.get(p) ?? []) if (!set.has(imp)) direct.add(imp);
    if (direct.size < min) continue;
    const reached = new Set<string>(direct);
    let frontier = [...direct];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const f of frontier) for (const imp of g.reverse.get(f) ?? []) if (!set.has(imp) && !reached.has(imp)) { reached.add(imp); next.push(imp); }
      frontier = next;
    }
    out.push({ path: gp, importers: direct.size, transitive: reached.size, indexedFiles: inside.length });
  }
  return out.sort((a, b) => b.importers - a.importers || cmp(a.path, b.path)).slice(0, opts.max ?? 15);
}
