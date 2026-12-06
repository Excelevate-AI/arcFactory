import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../domain/digest.ts';
import type { Iso } from '../domain/types.ts';
import type { SourceCheck, SourceRef } from './types.ts';

export interface VerifySourcesOptions {
  repoRoot: string;
  now: Date | Iso;
  /** Sources older than this (by `checkedAt`) are stale. */
  maxAgeMs?: number;
  /** Injectable reader; defaults to node:fs. May throw. */
  readFile?: (absolutePath: string) => Uint8Array | string;
}

/** Only these kinds can be file-backed; git and event refs are ids the controller verifies elsewhere. */
const FILE_KINDS: SourceRef['kind'][] = ['map', 'receipt', 'checker'];
const looksLikePath = (ref: string) => /[\\/]/.test(ref) || /\.[A-Za-z0-9]{1,8}$/.test(ref);
const bareDigest = (d: string) => d.replace(/^sha256:/i, '').toLowerCase();

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Check existence and digest of file-backed sources and the age of every source. Each source lands in one bucket. */
export function verifySources(sources: SourceRef[], opts: VerifySourcesOptions): SourceCheck {
  const out: SourceCheck = { unavailable: [], stale: [], ok: [] };
  const now = new Date(opts.now).getTime();
  const read = opts.readFile ?? ((p: string) => readFileSync(p));
  const root = path.resolve(opts.repoRoot);
  for (const s of sources) {
    if (FILE_KINDS.includes(s.kind) && looksLikePath(s.ref)) {
      if (path.isAbsolute(s.ref) || path.win32.isAbsolute(s.ref)) { out.unavailable.push(s); continue; }
      const abs = path.resolve(root, s.ref);
      if (!inside(root, abs)) { out.unavailable.push(s); continue; }
      let bytes: Uint8Array | string;
      try {
        try {
          if (!inside(realpathSync(root), realpathSync(abs))) { out.unavailable.push(s); continue; }
        } catch { /* missing path: the reader below decides */ }
        bytes = read(abs);
      } catch { out.unavailable.push(s); continue; }
      if (s.digest !== undefined && bareDigest(s.digest) !== sha256Hex(bytes)) { out.stale.push(s); continue; }
    }
    const aged = opts.maxAgeMs !== undefined && now - new Date(s.checkedAt).getTime() > opts.maxAgeMs;
    (aged ? out.stale : out.ok).push(s);
  }
  return out;
}
