// One shape for every lens answer, used by the CLI (rendered as text or printed as JSON) and by the MCP tools (printed as JSON). Each answer is
// labelled advisory and carries the coverage of the index it came from, so no caller can show a result without its limits.
import type { Freshness } from './load.ts';
import { blast, coverageOf, find, resolveTarget, route, users } from './query.ts';
import type { BlastResult, CoverageSummary, FindResult, Graph, RouteResult, Target, UsersResult } from './query.ts';
import { ADVISORY } from './types.ts';

export interface IndexNote { hash: string; saved: Freshness; reason?: string; filesScanned: number; filesReused: number }

export interface Base { schemaVersion: 1; advisory: typeof ADVISORY; tool: string; status: 'ok' | 'ambiguous' | 'none' | 'refused'; message?: string; coverage: CoverageSummary; index: IndexNote }

export type Candidate = { kind: 'file'; path: string } | { kind: 'symbol'; path: string; name: string; symbolKind: string; line: number };

const asCandidate = (t: Extract<Target, { kind: 'ambiguous' }>['candidates'][number]): Candidate => (t.kind === 'file' ? t : { kind: 'symbol', path: t.def.path, name: t.def.name, symbolKind: t.def.kind, line: t.def.line });

const base = (g: Graph, note: IndexNote, tool: string, status: Base['status'], message?: string): Base => ({
  schemaVersion: 1, advisory: ADVISORY, tool, status, ...(message ? { message } : {}), coverage: coverageOf(g.index), index: note,
});

export type FindAnswer = Base & { query: string } & Pick<FindResult, 'files' | 'symbols' | 'similar'>;
export function askFind(g: Graph, note: IndexNote, query: string, opts: { root?: string } = {}): FindAnswer {
  const r = find(g, query, opts);
  const empty = { files: [], symbols: [], similar: [] };
  if (r.refused) return { ...base(g, note, 'find', 'refused', r.refused), query, ...empty };
  const none = r.files.length === 0 && r.symbols.length === 0;
  return { ...base(g, note, 'find', none ? 'none' : 'ok', none ? 'nothing in the index has that name or path' : undefined), query, files: r.files, symbols: r.symbols, similar: r.similar };
}

type Resolved = { ok: true; target: Extract<Target, { kind: 'file' | 'symbol' }> } | { ok: false; answer: Base & { arg: string; candidates: Candidate[] } };
function resolved(g: Graph, note: IndexNote, tool: string, arg: string, root: string | undefined, want: 'file' | 'any'): Resolved {
  const t = resolveTarget(g, arg, { ...(root !== undefined ? { root } : {}), want });
  if (t.kind === 'file' || t.kind === 'symbol') return { ok: true, target: t };
  if (t.kind === 'ambiguous') return { ok: false, answer: { ...base(g, note, tool, 'ambiguous', 'several things match; none was chosen. Name one exactly (a path, or path#symbol).'), arg, candidates: t.candidates.map(asCandidate) } };
  return { ok: false, answer: { ...base(g, note, tool, t.kind === 'refused' ? 'refused' : 'none', t.reason), arg, candidates: [] } };
}

export type UsersAnswer = Base & { arg: string; candidates: Candidate[] } & Partial<Pick<UsersResult, 'target' | 'importers' | 'callers' | 'maybe' | 'total' | 'truncated'>>;
export function askUsers(g: Graph, note: IndexNote, arg: string, opts: { root?: string; limit?: number } = {}): UsersAnswer {
  const r = resolved(g, note, 'users', arg, opts.root, 'any');
  if (!r.ok) return r.answer;
  const u = users(g, r.target, opts.limit !== undefined ? { limit: opts.limit } : {});
  return { ...base(g, note, 'users', 'ok'), arg, candidates: [], ...u };
}

export type BlastAnswer = Base & { arg: string; candidates: Candidate[] } & Partial<Omit<BlastResult, 'root'>> & { root?: string };
export function askBlast(g: Graph, note: IndexNote, arg: string, opts: { root?: string; depth?: number; limit?: number } = {}): BlastAnswer {
  const r = resolved(g, note, 'blast', arg, opts.root, 'file');
  if (!r.ok) return r.answer;
  if (r.target.kind !== 'file') return { ...base(g, note, 'blast', 'none', 'blast takes a file'), arg, candidates: [] };
  const b = blast(g, r.target.path, { ...(opts.depth !== undefined ? { depth: opts.depth } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}) });
  return { ...base(g, note, 'blast', 'ok'), arg, candidates: [], ...b };
}

export type RouteAnswer = Base & { from: string; to: string; candidates: Candidate[] } & Partial<Pick<RouteResult, 'found' | 'direction' | 'path' | 'hops'>>;
export function askRoute(g: Graph, note: IndexNote, a: string, b: string, opts: { root?: string } = {}): RouteAnswer {
  const ra = resolved(g, note, 'route', a, opts.root, 'file');
  if (!ra.ok) return { ...ra.answer, from: a, to: b };
  const rb = resolved(g, note, 'route', b, opts.root, 'file');
  if (!rb.ok) return { ...rb.answer, from: a, to: b };
  if (ra.target.kind !== 'file' || rb.target.kind !== 'file') return { ...base(g, note, 'route', 'none', 'route takes two files'), from: a, to: b, candidates: [] };
  const r = route(g, ra.target.path, rb.target.path);
  return {
    ...base(g, note, 'route', r.found ? 'ok' : 'none', r.found ? undefined : 'no static route found'),
    from: r.from, to: r.to, candidates: [], found: r.found, ...(r.direction ? { direction: r.direction } : {}), path: r.path, hops: r.hops,
  };
}

export type CoverageAnswer = Base & { limits: string[] };
export const LIMITS: readonly string[] = [
  'Languages: TypeScript/JavaScript (.ts .tsx .mts .cts .js .jsx .mjs .cjs) and Python (.py) only. Every other source language is counted and not indexed.',
  'Names, not types: a call is linked only when exactly one definition matches through a local name, an import or a module qualifier; method calls on values are never linked.',
  'Imports: relative paths and Python modules found under the repository are resolved; package names and path aliases (tsconfig paths, package.json maps) are not. Several candidate targets are listed, never picked.',
  'Dynamic imports with a literal path (import("./x"), require("./x")) count as edges; computed ones are counted and not resolved. Re-export chains are followed to a depth of 12.',
  'Files over the size cap, binary or unreadable files, symbolic links and the skipped directories are not indexed; the counts above say how many.',
];
export function askCoverage(g: Graph, note: IndexNote): CoverageAnswer {
  return { ...base(g, note, 'coverage', 'ok'), limits: [...LIMITS] };
}
