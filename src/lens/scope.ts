// Which index files a slice's declared scope covers. Same entry shapes the controller accepts in `allowedPaths`: an exact file, a whole-segment
// directory prefix (`src/auth` or `src/auth/`), or a glob with `*` (one level) and `**` (any depth). Our own matcher; it never touches the disk.
import { confinePath } from './paths.ts';

function segmentRegex(seg: string): string {
  return seg.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
}

/** A matcher for one scope entry, or null when the entry is not a usable repo-relative path. */
export function scopeMatcher(entry: string): ((path: string) => boolean) | null {
  const c = confinePath(entry.replace(/\*/g, 'x'));
  if (!c.ok) return null;
  const segs = entry.replaceAll('\\', '/').split('/').filter((s) => s !== '' && s !== '.');
  if (segs.length === 0 || segs.includes('..')) return null;
  if (!segs.some((s) => s.includes('*'))) {
    return (path) => { const p = path.split('/'); return p.length >= segs.length && segs.every((s, i) => p[i] === s); };
  }
  let re = '^';
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === '**') re += last ? '[\\s\\S]*' : '(?:[^/]+/)*';
    else re += segmentRegex(seg) + (last ? '' : '/');
  });
  re += segs[segs.length - 1] === '**' ? '$' : '(?:/[\\s\\S]*)?$';
  const rx = new RegExp(re);
  return (path) => rx.test(path);
}

export function inScope(paths: readonly string[], entries: readonly string[]): string[] {
  const ms = entries.map(scopeMatcher).filter((m): m is (p: string) => boolean => m !== null);
  return paths.filter((p) => ms.some((m) => m(p)));
}
