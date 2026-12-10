// Adapted from VeriFact (MIT, same author). See NOTICE.
import { readBlobs, readCommitTree, gitRunnerFor } from './gitHead.ts';
import type { CommitEntry, GitRunner } from './gitHead.ts';
import { MAX_SCAN_BYTES, scanFiles } from './scanner.ts';
import type { Finding, ScanInput } from './scanner.ts';

export interface SnapshotFile { path: string; mode: number; size: number; oid: string }

export type PrecopyResult =
  | { verdict: 'ok'; commit: string; files: SnapshotFile[]; suppressed: number }
  /** Nothing may be copied in. `findings` holds what was found; `reason` is always set. Neither contains a secret value. */
  | { verdict: 'blocked'; commit: string | null; reason: string; findings: Finding[] };

export interface PrecopyOptions {
  repo: string;
  /** Defaults to `HEAD`. */
  ref?: string;
  /** Finding digests the owner has accepted. */
  allowlist?: readonly string[];
  /** Injected in tests. Defaults to the real `git` on PATH. */
  git?: GitRunner;
}

const CHUNK_BYTES = 64 * 1024 * 1024;

/**
 * The gate before anything is copied into a room: it reads the committed files of `ref` (the pinned commit id is in the result, so a
 * later copy must use that id and not the moving ref), scans every one, and returns `ok` only when nothing is found. It writes nothing.
 *
 * Fail closed, always `blocked` and never an exception: a ref that does not resolve, git failing or returning something unparseable,
 * a symlink or submodule in the tree (not supported in a room snapshot), an oversized file, any finding.
 */
export async function precopyGate(o: PrecopyOptions): Promise<PrecopyResult> {
  const git = o.git ?? gitRunnerFor(o.repo);
  let commit: string | null = null;
  try {
    const tree = await readCommitTree(git, o.ref ?? 'HEAD');
    commit = tree.commit;
    if (tree.unsupported.length > 0) {
      return { verdict: 'blocked', commit, reason: `commit ${commit} holds entries a room snapshot cannot carry (${tree.unsupported.slice(0, 5).join('; ')}${tree.unsupported.length > 5 ? `; and ${tree.unsupported.length - 5} more` : ''})`, findings: [] };
    }
    const findings: Finding[] = [];
    let suppressed = 0;
    for (const chunk of chunks(tree.entries)) {
      const blobs = await readBlobs(git, chunk.filter((e) => e.size <= MAX_SCAN_BYTES).map((e) => e.oid));
      const inputs: ScanInput[] = chunk.map((e) => (e.size > MAX_SCAN_BYTES ? { path: e.path, unscannable: 'oversize' as const } : { path: e.path, content: blobs.get(e.oid)! }));
      const scan = scanFiles(inputs, { allowlist: o.allowlist ?? [] });
      findings.push(...scan.findings);
      suppressed += scan.suppressed;
    }
    if (findings.length > 0) {
      return { verdict: 'blocked', commit, reason: `pre-copy secret scan found ${findings.length} issue(s) in committed files at ${commit}`, findings };
    }
    return { verdict: 'ok', commit, files: tree.entries.map(({ path, mode, size, oid }) => ({ path, mode, size, oid })), suppressed };
  } catch (e) {
    return { verdict: 'blocked', commit, reason: `could not read the committed files: ${(e as Error).message}`, findings: [] };
  }
}

/** Path-ordered groups whose unique blobs total at most `CHUNK_BYTES`, so memory stays bounded and findings stay in path order. */
function* chunks(entries: readonly CommitEntry[]): Generator<CommitEntry[]> {
  let cur: CommitEntry[] = [];
  let bytes = 0;
  const seen = new Set<string>();
  for (const e of entries) {
    const add = e.size > MAX_SCAN_BYTES || seen.has(e.oid) ? 0 : e.size;
    if (cur.length > 0 && bytes + add > CHUNK_BYTES) {
      yield cur;
      cur = [];
      bytes = 0;
      seen.clear();
    }
    cur.push(e);
    if (add > 0) {
      bytes += add;
      seen.add(e.oid);
    }
  }
  if (cur.length > 0) yield cur;
}
