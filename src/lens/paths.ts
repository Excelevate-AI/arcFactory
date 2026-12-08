// Path arguments. A path given to a lens command or tool is only ever looked up in the index (it is never opened), but it is still held to the
// same rule as everything else here: it must name something inside the repository root, spelled the way the index spells it.
import { normalizeJoin } from './resolve.ts';

export type Confined = { ok: true; rel: string } | { ok: false; reason: string };

const stripTrailingSlash = (s: string): string => s.replace(/\/+$/, '');

/**
 * Repository-relative form of `input` (forward slashes, no `.` or `..`), or the reason it is refused. Refused: empty or oversized input, control
 * characters and NUL, `..` that climbs out of the root, a drive letter or UNC path (`C:\x`, `C:x`, `\\server\share`, `\\?\C:\x`), a colon in any
 * segment (Windows alternate data streams) and an absolute path that is not under `root`. `root`, when given, lets an absolute path under it
 * through as its relative form; a relative path is always taken relative to the root.
 */
export function confinePath(input: unknown, root?: string): Confined {
  if (typeof input !== 'string' || input === '') return { ok: false, reason: 'a path is required' };
  if (input.length > 1024) return { ok: false, reason: 'the path is longer than 1024 characters' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) return { ok: false, reason: 'the path contains a control character' };
  let p = input.replaceAll('\\', '/');
  const drive = /^[A-Za-z]:/.test(p);
  if (drive || p.startsWith('/')) {
    const r = root === undefined ? '' : stripTrailingSlash(root.replaceAll('\\', '/'));
    const same = (a: string, b: string): boolean => (/^[A-Za-z]:/.test(r) ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (r === '' || p.length <= r.length || !same(p.slice(0, r.length), r) || p[r.length] !== '/') {
      return { ok: false, reason: drive ? 'a drive-letter path is not inside the repository root' : p.startsWith('//') ? 'a network (UNC) path is not inside the repository root' : 'an absolute path is not inside the repository root' };
    }
    p = p.slice(r.length + 1);
  }
  const rel = normalizeJoin('', p);
  if (rel === null) return { ok: false, reason: 'the path climbs out of the repository root' };
  if (rel === '') return { ok: false, reason: 'a path is required' };
  if (rel.split('/').some((s) => s.includes(':'))) return { ok: false, reason: 'a colon in a path segment is not accepted' };
  return { ok: true, rel };
}

/** True when the text is shaped like a path (so it must pass `confinePath`) rather than a symbol name. */
export const looksLikePath = (s: string): boolean => /[\\/]/.test(s) || /^\.{1,2}$/.test(s) || /^[A-Za-z]:/.test(s) || /[\u0000-\u001f\u007f]/.test(s);
