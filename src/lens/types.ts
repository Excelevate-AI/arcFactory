// The lens index: plain data. Nothing here reads a file. See docs/LENS.md for what the index is, and is not.
//
// ADVISORY: everything in this index comes from our own line/token scan of source text. There is no type resolution, no build-tool
// configuration and no execution of repository code. It is a navigation aid, not a boundary and not evidence for any gate.

export const INDEX_SCHEMA = 'arcfactory.lens.index/1';
/** Bump when the scan or the resolution rules change: a saved index with another scanner version is rebuilt, never reused. */
export const SCANNER_VERSION = 'lens-scan/1';

export const ADVISORY = 'ADVISORY: a static, name-based index from our own line scan (no type resolution, no code is run). It is not a boundary and not evidence for any gate.';

export type Lang = 'ts' | 'py';
export const LANG_LABEL: Record<Lang, string> = { ts: 'TypeScript/JavaScript', py: 'Python' };

export type SymbolKind = 'function' | 'class' | 'const' | 'type' | 'interface' | 'enum' | 'namespace' | 'value';

export interface SymbolRec {
  name: string;
  kind: SymbolKind;
  line: number;
  /** TS/JS: carries an `export` (or is named in an export list). Python: the name does not start with an underscore. */
  exported: boolean;
}

/** `imported` is the name in the other module, `default` for a default import, or `*` for the whole module (a namespace or `import a.b`). */
export interface Binding { local: string; imported: string }

export type ImportKind = 'import' | 'require' | 'dynamic' | 'export-from' | 'export-all' | 'from' | 'from-star';
export type Resolution = 'file' | 'ambiguous' | 'external' | 'unindexed' | 'missing';

export interface ImportRec {
  spec: string;
  kind: ImportKind;
  line: number;
  typeOnly?: true;
  /** Python: the statement is indented (inside a function, `if` or `try`). */
  nested?: true;
  bindings: Binding[];
  /** `export { imported as exported } from spec`. */
  reexports?: Array<{ imported: string; exported: string }>;
  /** `file`: resolved to the repo file(s) in `to` (one, or two for a Python `from pkg import sub`). `ambiguous`: `candidates` lists them, none is chosen. */
  res: Resolution;
  to: string[];
  candidates?: string[];
}

export interface CallRec {
  name: string;
  /** The module binding it was called through (`ns.f()`, `pkg.mod.f()`). */
  qual?: string;
  lines: number[];
  /** `path#symbol` when exactly one definition matches. */
  to?: string;
  /** `path#symbol` list when several do. Nothing is chosen. */
  candidates?: string[];
}

export interface FileRec {
  path: string;
  lang: Lang;
  /** sha256 of the text with the BOM removed and CRLF folded to LF: the same on every platform and checkout. */
  hash: string;
  imports: ImportRec[];
  symbols: SymbolRec[];
  /** TS/JS export list (`export { a as b }`, `export default x`, CommonJS `exports.x`). `local` is null for an anonymous default. */
  exports: Array<{ name: string; local: string | null }>;
  calls: CallRec[];
  /** `import(x)`, `require(x)`, `__import__`, `importlib.import_module`: seen, not resolved. */
  dynamicUnresolved: number;
}

/** What one file says about itself, with no resolution against other files. This is what incremental updates reuse. */
export type RawFile = Omit<FileRec, 'imports' | 'calls'> & {
  imports: Array<Omit<ImportRec, 'res' | 'to' | 'candidates'>>;
  calls: Array<Omit<CallRec, 'to' | 'candidates'>>;
};

export interface Listed { count: number; paths: string[] }

export interface Coverage {
  indexed: Array<{ language: string; files: number }>;
  /** Source languages present that are NOT indexed. They have no graph at all. */
  notIndexed: Array<{ language: string; files: number; extensions: string[] }>;
  skipped: {
    oversize: Listed;
    binary: Listed;
    unreadable: Listed;
    generated: Listed;
    symlinks: number;
    unreadableDirs: number;
    dirs: string[];
    /** The walk stopped at its file or depth cap: every count is a lower bound. */
    truncated: boolean;
  };
  imports: { total: number; file: number; ambiguous: number; external: number; unindexed: number; missing: number; dynamicUnresolved: number };
  calls: { resolved: number; ambiguous: number };
}

export interface LensIndex {
  schema: typeof INDEX_SCHEMA;
  scanner: string;
  limits: { maxFileBytes: number; maxVisited: number };
  coverage: Coverage;
  files: FileRec[];
  /** sha256 of the canonical JSON of everything above. No clock, no absolute path, no platform value goes into it. */
  indexHash: string;
}

export interface UpdateStats { scanned: number; reused: number }
