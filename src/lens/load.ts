// Reading a saved index and bringing it up to date IN MEMORY. This module never writes: `lens build` (persist.ts) is the only writer.
import { lstatSync, readFileSync } from 'node:fs';
import { buildIndex, indexIsIntact } from './build.ts';
import { INDEX_SCHEMA, SCANNER_VERSION } from './types.ts';
import type { LensIndex, UpdateStats } from './types.ts';
import type { BuildOptions } from './build.ts';

export const MAX_INDEX_BYTES = 256 * 1024 * 1024;

export type SavedIndex =
  | { state: 'absent' }
  | { state: 'unusable'; reason: string }
  | { state: 'ok'; index: LensIndex };

/** Read the saved index file. A missing file is `absent`; a damaged, edited, foreign or older-scanner file is `unusable` with the reason, never an error. */
export function readSavedIndex(path: string | null): SavedIndex {
  if (path === null) return { state: 'absent' };
  let text: string;
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return { state: 'unusable', reason: 'it is not a regular file' };
    if (st.size > MAX_INDEX_BYTES) return { state: 'unusable', reason: 'it is larger than the size cap' };
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'absent' } : { state: 'unusable', reason: 'it could not be read' };
  }
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { state: 'unusable', reason: 'it is not valid JSON' }; }
  const d = doc as Partial<LensIndex> | null;
  if (typeof d !== 'object' || d === null || d.schema !== INDEX_SCHEMA) return { state: 'unusable', reason: 'it is not an arcFactory lens index of this schema' };
  if (d.scanner !== SCANNER_VERSION) return { state: 'unusable', reason: `it was built by ${String(d.scanner)}, this is ${SCANNER_VERSION}` };
  if (!Array.isArray(d.files) || typeof d.indexHash !== 'string' || typeof d.coverage !== 'object' || d.coverage === null || typeof d.limits !== 'object' || d.limits === null) return { state: 'unusable', reason: 'it is missing required fields' };
  const index = d as LensIndex;
  if (!indexIsIntact(index)) return { state: 'unusable', reason: 'its content does not match its own hash (edited or damaged)' };
  return { state: 'ok', index };
}

export type Freshness = 'none' | 'current' | 'refreshed' | 'unusable';

export interface Loaded {
  index: LensIndex;
  /** `none`: no saved index, so this one was built in memory. `current`: the saved index matches the files. `refreshed`: it was behind and was brought up to date in memory (nothing was written). `unusable`: the saved file was ignored. */
  saved: Freshness;
  reason?: string;
  /** Files re-scanned and reused while bringing the saved index up to date. */
  stats: UpdateStats;
}

/**
 * The index to answer from: the saved one brought up to date against the files (only changed files are re-scanned), or one built in memory when there is
 * none. Nothing is written, so a query never changes the repository or any state directory.
 */
export function loadIndex(root: string, savedPath: string | null, opts: BuildOptions = {}): Loaded {
  const saved = readSavedIndex(savedPath);
  if (saved.state === 'ok') {
    const { index, stats } = buildIndex(root, { ...opts, prev: saved.index });
    return { index, saved: index.indexHash === saved.index.indexHash ? 'current' : 'refreshed', stats };
  }
  const { index, stats } = buildIndex(root, opts);
  return saved.state === 'unusable' ? { index, saved: 'unusable', reason: saved.reason, stats } : { index, saved: 'none', stats };
}
