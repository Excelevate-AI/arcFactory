import { realpathSync } from 'node:fs';
import path from 'node:path';
import { readCapped } from '../adopt/safe.ts';
import { sha256Hex } from '../domain/digest.ts';
import type { RequirementsFile } from './schema.ts';
import { REQUIREMENT_LIMITS, requirementsDigest, shown, validateRequirements } from './schema.ts';

export type ReadRequirements =
  | { ok: true; file: RequirementsFile; digest: string; bytes: number; rawSha256: string }
  | { ok: false; kind: 'missing' | 'unreadable' | 'invalid'; reason: string; errors: string[] };

const refuse = (kind: 'missing' | 'unreadable' | 'invalid', reason: string, errors: string[] = [reason]): ReadRequirements => ({ ok: false, kind, reason, errors });

const inside = (root: string, target: string): boolean => { const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

/**
 * Reads and validates the requirements file the map names. Safe in the way the rest of the repository reading is: the path must be inside the
 * repository, a symbolic link (at the file or in a parent directory, including a Windows junction) that leaves it is refused, the size is
 * capped before reading, binary content is refused, and a UTF-8 byte-order mark and CRLF line endings are tolerated. Never throws.
 */
export function readRequirementsFile(repoRoot: string, rel: string): ReadRequirements {
  const parts = rel.split('/');
  if (rel === '' || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || parts.some((p) => p === '' || p === '.' || p === '..')) {
    return refuse('unreadable', `${shown(rel)} is not a path inside the repository`);
  }
  let realRoot: string;
  try { realRoot = realpathSync.native(repoRoot); } catch { return refuse('unreadable', 'the repository root cannot be resolved'); }
  const out = readCapped(repoRoot, rel, REQUIREMENT_LIMITS.fileBytes);
  switch (out.kind) {
    case 'absent': return refuse('missing', `${rel} does not exist`);
    case 'symlink': return refuse('unreadable', `${rel} is a symbolic link; the requirements file must be a regular file inside the repository`);
    case 'not_file': return refuse('unreadable', `${rel} is not a regular file`);
    case 'too_large': return refuse('unreadable', `${rel} is larger than 256 KiB (${out.bytes} bytes); a requirements file is a short list`);
    case 'binary': return refuse('unreadable', `${rel} is not a text file`);
    case 'unreadable': return refuse('unreadable', `${rel} cannot be read (${out.reason})`);
    case 'text': break;
  }
  // The final component is not a link (readCapped), but a parent directory may be one that leads out of the repository.
  try {
    if (!inside(realRoot, realpathSync.native(path.join(repoRoot, ...parts)))) return refuse('unreadable', `${rel} resolves outside the repository (a parent directory is a symbolic link or junction)`);
  } catch { return refuse('unreadable', `${rel} cannot be resolved`); }
  const text = out.text.charCodeAt(0) === 0xfeff ? out.text.slice(1) : out.text;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return refuse('invalid', `${rel} is not valid JSON: ${shown((e as Error).message, 160)}`); }
  const valid = validateRequirements(raw);
  if (!valid.ok) return refuse('invalid', `${rel} is not a valid requirements file (${valid.errors.length} problem${valid.errors.length === 1 ? '' : 's'}): ${valid.errors[0]}`, valid.errors);
  return { ok: true, file: valid.value, digest: requirementsDigest(valid.value), bytes: Buffer.byteLength(out.text, 'utf8'), rawSha256: sha256Hex(out.text) };
}
