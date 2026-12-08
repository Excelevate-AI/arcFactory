// Build and update the index. Reads the repository (read-only), scans each indexed-language file, resolves, and returns the index.
// `buildIndex` is the only entry point: with a previous index it re-scans only files whose content hash changed. The result never depends
// on whether a previous index was given (docs/LENS.md, "Incremental updates").
import { scanPy } from './scan-py.ts';
import { scanTs } from './scan-ts.ts';
import { resolveAll } from './resolve.ts';
import { canonicalJson, cmp, sha256 } from './text.ts';
import type { Coverage, FileRec, Lang, LensIndex, Listed, RawFile, UpdateStats } from './types.ts';
import { INDEX_SCHEMA, LANG_LABEL, SCANNER_VERSION } from './types.ts';
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_VISITED, extOf, isGeneratedName, langOf, otherLanguageOf, readSource, walkRepo } from './walk.ts';

export interface BuildOptions {
  maxFileBytes?: number;
  maxVisited?: number;
  maxDepth?: number;
  /** A previous index to reuse. Ignored when its scanner version or limits differ. */
  prev?: LensIndex | null;
}

const LIST_CAP = 20;
const listed = (paths: string[]): Listed => ({ count: paths.length, paths: [...paths].sort(cmp).slice(0, LIST_CAP) });

/** Facts of a file as saved: the resolution fields are dropped, because other files may have changed what they resolve to. */
function rawOf(f: FileRec): RawFile {
  return {
    path: f.path, lang: f.lang, hash: f.hash, symbols: f.symbols, exports: f.exports, dynamicUnresolved: f.dynamicUnresolved,
    imports: f.imports.map(({ res: _r, to: _t, candidates: _c, ...rest }) => rest),
    calls: f.calls.map(({ to: _t, candidates: _c, ...rest }) => rest),
  };
}

function scanText(path: string, lang: Lang, text: string): RawFile {
  const facts = lang === 'ts' ? scanTs(text) : scanPy(text);
  return { path, lang, hash: sha256(text), ...facts };
}

export function buildIndex(root: string, opts: BuildOptions = {}): { index: LensIndex; stats: UpdateStats } {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxVisited = opts.maxVisited ?? DEFAULT_MAX_VISITED;
  const limits = { maxFileBytes, maxVisited };
  const prev = opts.prev && opts.prev.scanner === SCANNER_VERSION && opts.prev.schema === INDEX_SCHEMA && canonicalJson(opts.prev.limits) === canonicalJson(limits) ? opts.prev : null;
  const prevRaw = new Map((prev?.files ?? []).map((f) => [f.path, rawOf(f)] as const));

  const walk = walkRepo(root, { maxVisited, maxDepth: opts.maxDepth ?? DEFAULT_MAX_DEPTH });
  const allPaths = new Set(walk.files.map((f) => f.path));
  const raws: RawFile[] = [];
  const oversize: string[] = [];
  const binary: string[] = [];
  const unreadable: string[] = [];
  const generated: string[] = [];
  const otherCounts = new Map<string, { files: number; ext: Set<string> }>();
  const stats: UpdateStats = { scanned: 0, reused: 0 };

  for (const w of walk.files) {
    const lang = langOf(w.path);
    if (lang === null) {
      const other = otherLanguageOf(w.path);
      if (other !== null) {
        const e = otherCounts.get(other) ?? { files: 0, ext: new Set<string>() };
        e.files++;
        e.ext.add(extOf(w.path));
        otherCounts.set(other, e);
      }
      continue;
    }
    if (isGeneratedName(w.path)) { generated.push(w.path); continue; }
    const r = readSource(root, w.path, maxFileBytes);
    if (r.kind === 'oversize') { oversize.push(w.path); continue; }
    if (r.kind === 'binary') { binary.push(w.path); continue; }
    if (r.kind === 'unreadable') { unreadable.push(w.path); continue; }
    const hash = sha256(r.text);
    const old = prevRaw.get(w.path);
    if (old && old.hash === hash && old.lang === lang) { raws.push(old); stats.reused++; continue; }
    raws.push(scanText(w.path, lang, r.text));
    stats.scanned++;
  }

  const files = resolveAll(raws, allPaths);
  const count = (l: Lang): number => files.filter((f) => f.lang === l).length;
  const importRecs = files.flatMap((f) => f.imports);
  const callRecs = files.flatMap((f) => f.calls);
  const coverage: Coverage = {
    indexed: (['ts', 'py'] as const).map((l) => ({ language: LANG_LABEL[l], files: count(l) })).filter((x) => x.files > 0),
    notIndexed: [...otherCounts].map(([language, v]) => ({ language, files: v.files, extensions: [...v.ext].sort(cmp) })).sort((a, b) => cmp(a.language, b.language)),
    skipped: {
      oversize: listed(oversize), binary: listed(binary), unreadable: listed(unreadable), generated: listed(generated),
      symlinks: walk.symlinks, unreadableDirs: walk.unreadableDirs, dirs: walk.skippedDirs, truncated: walk.truncated,
    },
    imports: {
      total: importRecs.length,
      file: importRecs.filter((i) => i.res === 'file').length, ambiguous: importRecs.filter((i) => i.res === 'ambiguous').length,
      external: importRecs.filter((i) => i.res === 'external').length, unindexed: importRecs.filter((i) => i.res === 'unindexed').length,
      missing: importRecs.filter((i) => i.res === 'missing').length, dynamicUnresolved: files.reduce((n, f) => n + f.dynamicUnresolved, 0),
    },
    calls: { resolved: callRecs.filter((c) => c.to !== undefined).length, ambiguous: callRecs.filter((c) => c.candidates !== undefined).length },
  };
  const body = { schema: INDEX_SCHEMA, scanner: SCANNER_VERSION, limits, coverage, files };
  const index: LensIndex = { ...body, schema: INDEX_SCHEMA, indexHash: sha256(canonicalJson(body)) };
  return { index, stats };
}

/** The saved form: canonical JSON and a final newline. Equal indexes give equal bytes. */
export const serializeIndex = (index: LensIndex): string => `${canonicalJson(index)}\n`;

/** Recompute the hash an index should carry; false when the file was edited or damaged. */
export function indexIsIntact(index: LensIndex): boolean {
  const { indexHash, ...body } = index;
  return sha256(canonicalJson(body)) === indexHash;
}
