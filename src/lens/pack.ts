// The lens's contribution to a slice pack: advisory context about the code around a slice's declared scope. Reads (the saved index and the
// repository's files) and returns plain data; it never writes. With no saved index it returns `not_built` and the pack is exactly what it was
// before the lens existed.
import { buildIndex } from './build.ts';
import { readSavedIndex } from './load.ts';
import { buildGraph, neighbourhood } from './query.ts';

export type SliceNeighbourhood =
  | { state: 'ok'; source: string; text: string }
  | { state: 'not_built' }
  | { state: 'unusable'; reason: string }
  | { state: 'empty'; reason: string };

/**
 * `savedPath`: where `arcfactory lens build` saved the index, or null. The saved index is brought up to date against the files in memory (only
 * changed files are re-scanned), so the pack never describes a tree that has moved on. `scope`: the slice's `allowedPaths`.
 */
export function sliceNeighbourhood(root: string, savedPath: string | null, scope: readonly string[]): SliceNeighbourhood {
  try {
    const saved = readSavedIndex(savedPath);
    if (saved.state === 'absent') return { state: 'not_built' };
    if (saved.state === 'unusable') return { state: 'unusable', reason: saved.reason };
    const { index } = buildIndex(root, { prev: saved.index });
    const n = neighbourhood(buildGraph(index), scope);
    return n.state === 'ok' ? { state: 'ok', source: n.source, text: n.text } : { state: 'empty', reason: n.reason };
  } catch {
    return { state: 'unusable', reason: 'the lens failed while reading the repository' };
  }
}
