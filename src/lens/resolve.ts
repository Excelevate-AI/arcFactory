// Resolution: from what each file says about itself (RawFile) to edges between files and from call sites to definitions. Pure and
// deterministic: the result depends only on the raw facts and the set of file paths. A name that matches several definitions, and an
// import that could mean several files, is recorded as a candidate list; nothing is ever picked by guess.
import { cmp } from './text.ts';
import type { CallRec, FileRec, ImportRec, RawFile, Resolution, SymbolKind } from './types.ts';

export interface Def { path: string; name: string; kind: SymbolKind; line: number }
export const defKey = (d: { path: string; name: string }): string => `${d.path}#${d.name}`;

const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const TS_INDEXED_EXT = /\.(?:[cm]?[jt]sx?)$/;
const JS_TO_TS: Record<string, readonly string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx', '.ts'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** `a/b/../c` to `a/c`; null when the path climbs out of the repository root. */
export function normalizeJoin(dir: string, rel: string): string | null {
  const out: string[] = dir === '' ? [] : dir.split('/');
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (out.length === 0) return null; out.pop(); continue; }
    out.push(seg);
  }
  return out.join('/');
}

type Target = { res: Resolution; to: string[]; candidates?: string[] };
const file = (to: string[]): Target => ({ res: 'file', to });
const missing: Target = { res: 'missing', to: [] };

/** A TS/JS specifier to repo files. Package names and path aliases (no leading dot) are `external`: tsconfig paths and package.json maps are not read. */
export function resolveTs(from: string, spec: string, indexed: ReadonlySet<string>, all: ReadonlySet<string>): Target {
  if (spec === '') return missing;
  if (spec.startsWith('node:') || !(spec.startsWith('.') || spec.startsWith('/'))) return { res: 'external', to: [] };
  if (spec.startsWith('/')) return missing;
  const base = normalizeJoin(dirOf(from), spec);
  if (base === null || base === '') return missing;
  const pick = (list: string[]): Target | null => {
    const found = [...new Set(list.filter((p) => indexed.has(p)))].sort(cmp);
    if (found.length === 1) return file(found);
    if (found.length > 1) return { res: 'ambiguous', to: [], candidates: found };
    return null;
  };
  const dot = base.lastIndexOf('.');
  const ext = dot > base.lastIndexOf('/') ? base.slice(dot).toLowerCase() : '';
  if (spec.endsWith('/')) return pick(TS_EXTS.map((e) => `${base}/index${e}`)) ?? missing;
  if (ext in JS_TO_TS) {
    const stem = base.slice(0, base.length - ext.length);
    return pick([base, ...JS_TO_TS[ext]!.map((e) => `${stem}${e}`)]) ?? missing;
  }
  if (TS_INDEXED_EXT.test(base)) return pick([base]) ?? missing;
  if (all.has(base) && !indexed.has(base)) return { res: 'unindexed', to: [] };
  return pick(TS_EXTS.map((e) => `${base}${e}`)) ?? pick(TS_EXTS.map((e) => `${base}/index${e}`)) ?? missing;
}

function moduleFiles(baseDir: string, parts: readonly string[], indexed: ReadonlySet<string>): string[] {
  const at = (rel: string): string => (baseDir === '' ? rel : `${baseDir}/${rel}`);
  const cands = parts.length === 0 ? [at('__init__.py')] : [at(`${parts.join('/')}.py`), at(`${parts.join('/')}/__init__.py`)];
  return cands.filter((p) => indexed.has(p)).sort(cmp);
}

/** Where a dotted absolute module is searched: the importing file's own directory, then each parent up to the root, then `src` and `lib` at the root. */
function pyRoots(from: string): string[] {
  const roots: string[] = [];
  let d = dirOf(from);
  for (;;) {
    roots.push(d);
    if (d === '') break;
    d = dirOf(d);
  }
  for (const c of ['src', 'lib']) if (!roots.includes(c)) roots.push(c);
  return roots;
}

/** A Python import to repo files. */
export function resolvePy(from: string, rec: Pick<ImportRec, 'spec' | 'kind' | 'bindings'>, raws: ReadonlyMap<string, RawFile>, indexed: ReadonlySet<string>): Target {
  const m = /^(\.*)(.*)$/.exec(rec.spec)!;
  const dots = m[1]!.length;
  const parts = m[2]! === '' ? [] : m[2]!.split('.');
  const relative = dots > 0;
  const roots = relative ? [] : pyRoots(from);
  let relBase: string | null = null;
  if (relative) {
    relBase = dirOf(from);
    for (let k = 1; k < dots; k++) {
      if (relBase === '') return missing;
      relBase = dirOf(relBase);
    }
  }
  /** Files for a module path: relative to the dots, or the nearest root that has it. */
  const find = (p: readonly string[]): string[] => {
    if (relBase !== null) return moduleFiles(relBase, p, indexed);
    for (const r of roots) { const f = moduleFiles(r, p, indexed); if (f.length > 0) return f; }
    return [];
  };
  const none: Target = relative ? missing : { res: 'external', to: [] };
  const mod = find(parts);
  if (mod.length > 1) return { res: 'ambiguous', to: [], candidates: mod };
  if (rec.kind === 'import') return mod.length === 1 ? file(mod) : none;
  const to = new Set<string>(mod);
  if (rec.kind === 'from') {
    const modFacts = mod.length === 1 ? raws.get(mod[0]!) : undefined;
    for (const b of rec.bindings) {
      // `from pkg import name` is the attribute `name` of pkg when pkg defines or imports it, and the submodule pkg.name otherwise.
      if (modFacts && (modFacts.symbols.some((s) => s.name === b.imported) || modFacts.imports.some((i) => i.bindings.some((x) => x.local === b.imported)))) continue;
      if (mod.length === 1 && !mod[0]!.endsWith('/__init__.py')) continue;
      const sub = find([...parts, b.imported]);
      if (sub.length === 1) to.add(sub[0]!);
    }
  }
  return to.size > 0 ? file([...to].sort(cmp)) : none;
}

// ---- exports and calls ---------------------------------------------------------------------------------------------------------

type Ctx = { byPath: ReadonlyMap<string, FileRec> };

/** Definitions that `name` means when imported from `path`, following re-exports. One result is a unique definition; several are candidates. */
export function lookupExport(ctx: Ctx, path: string, name: string, seen: Set<string> = new Set(), depth = 0): Def[] {
  const f = ctx.byPath.get(path);
  const key = `${path}\u0000${name}`;
  if (!f || depth > 12 || seen.has(key)) return [];
  seen.add(key);
  const out = new Map<string, Def>();
  const add = (d: Def): void => { out.set(defKey(d), d); };
  const sym = (n: string): Def | null => { const s = f.symbols.find((x) => x.name === n); return s ? { path, name: s.name, kind: s.kind, line: s.line } : null; };
  const follow = (rec: ImportRec, imported: string): void => { for (const t of rec.to) for (const d of lookupExport(ctx, t, imported, seen, depth + 1)) add(d); };

  if (f.lang === 'ts') {
    for (const e of f.exports) {
      if (e.name !== name || e.local === null) continue;
      const s = sym(e.local);
      if (s) { add(s); continue; }
      for (const rec of f.imports) for (const b of rec.bindings) if (b.local === e.local && b.imported !== '*') follow(rec, b.imported);
    }
    const direct = f.symbols.find((x) => x.name === name && x.exported);
    if (direct) add({ path, name: direct.name, kind: direct.kind, line: direct.line });
    for (const rec of f.imports) {
      if (rec.kind === 'export-from') for (const r of rec.reexports ?? []) if (r.exported === name && r.imported !== '*') follow(rec, r.imported);
    }
    if (name !== 'default') for (const rec of f.imports) if (rec.kind === 'export-all') follow(rec, name);
  } else {
    const s = sym(name);
    if (s) add(s);
    else {
      for (const rec of f.imports) for (const b of rec.bindings) if (b.local === name && rec.kind === 'from') follow(rec, b.imported);
      for (const rec of f.imports) if (rec.kind === 'from-star') follow(rec, name);
    }
  }
  return [...out.values()].sort((a, b) => cmp(defKey(a), defKey(b)));
}

const moduleName = (p: string): string => { const parts = p.replace(/\.py$/, '').split('/'); const last = parts.pop()!; return last === '__init__' ? (parts.pop() ?? '') : last; };

/** The repo files a name used as a module (`ns` in `ns.f()`) stands for: whole-module bindings, and Python `from pkg import mod`. */
function moduleTargets(f: FileRec, local: string): string[] {
  const out = new Set<string>();
  for (const rec of f.imports) for (const b of rec.bindings) {
    if (b.local !== local) continue;
    if (b.imported === '*') for (const t of rec.to) out.add(t);
    else if (rec.kind === 'from') for (const t of rec.to) if (moduleName(t) === b.imported) out.add(t);
  }
  return [...out].sort(cmp);
}

function resolveCall(ctx: Ctx, f: FileRec, c: Pick<CallRec, 'name' | 'qual'>): Def[] {
  const out = new Map<string, Def>();
  const add = (d: Def): void => { out.set(defKey(d), d); };
  if (c.qual !== undefined) {
    for (const t of moduleTargets(f, c.qual)) for (const d of lookupExport(ctx, t, c.name)) add(d);
  } else {
    const own = f.symbols.find((s) => s.name === c.name);
    if (own) add({ path: f.path, name: own.name, kind: own.kind, line: own.line });
    else {
      for (const rec of f.imports) for (const b of rec.bindings) {
        if (b.local !== c.name || b.imported === '*') continue;
        for (const t of rec.to) for (const d of lookupExport(ctx, t, b.imported)) add(d);
      }
    }
  }
  return [...out.values()].sort((a, b) => cmp(defKey(a), defKey(b)));
}

/** Resolve every file's imports and calls against the others. Input order does not matter; output is sorted by path. */
export function resolveAll(raws: readonly RawFile[], allPaths: ReadonlySet<string>): FileRec[] {
  const rawByPath = new Map(raws.map((r) => [r.path, r] as const));
  const indexed = new Set(rawByPath.keys());
  const resolved = new Map<string, FileRec>();
  for (const raw of [...raws].sort((a, b) => cmp(a.path, b.path))) {
    const imports: ImportRec[] = raw.imports.map((i) => {
      const t = raw.lang === 'ts' ? resolveTs(raw.path, i.spec, indexed, allPaths) : resolvePy(raw.path, i, rawByPath, indexed);
      const rec: ImportRec = { ...i, res: t.res, to: t.to, ...(t.candidates ? { candidates: t.candidates } : {}) };
      return rec;
    });
    resolved.set(raw.path, { ...raw, imports, calls: raw.calls.map((c) => ({ ...c })) });
  }
  const ctx: Ctx = { byPath: resolved };
  for (const f of resolved.values()) {
    f.calls = f.calls.map((c): CallRec => {
      const { to: _to, candidates: _cands, ...base } = c;
      const defs = resolveCall(ctx, f, base);
      const lines = [...base.lines].sort((a, b) => a - b);
      if (defs.length === 1) return { ...base, lines, to: defKey(defs[0]!) };
      if (defs.length > 1) return { ...base, lines, candidates: defs.map(defKey) };
      return { ...base, lines };
    }).sort((a, b) => cmp(a.qual ?? '', b.qual ?? '') || cmp(a.name, b.name));
  }
  return [...resolved.values()];
}

