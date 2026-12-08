import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Blocker } from './types.ts';

/** Real path of `p` even when its tail does not exist yet: realpath of the deepest existing ancestor plus the rest. */
function realResolve(p: string): string {
  const tail: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(realpathSync(cur), ...tail);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function inside(outer: string, inner: string): boolean {
  const win = process.platform === 'win32';
  const rel = path.relative(win ? outer.toLowerCase() : outer, win ? inner.toLowerCase() : inner);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * `projectStateDir` only compares strings, so a symlink or junction can still point private run state into the
 * maker's editable tree. Resolve both sides through the filesystem first. (The store should adopt this check.)
 */
export function stateDirBlocker(repoRoot: string, stateDir: string): Blocker | null {
  const repo = realResolve(repoRoot);
  const dir = realResolve(stateDir);
  if (!inside(repo, dir)) return null;
  return {
    kind: 'state_dir', stage: 'preflight', workChanged: false,
    what: `state directory ${stateDir} resolves inside the repository (${dir} is under ${repo}); private run state must not be editable by the maker`,
    instruction: 'Point the project state directory at a location outside the repository (remove the symlink or junction), then run "arcfactory resume".',
  };
}
