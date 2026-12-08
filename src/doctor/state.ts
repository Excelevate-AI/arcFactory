import { rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Result } from '../domain/result.ts';
import type { DoctorItem } from './types.ts';

const STATE_ENV = 'XDG_STATE_HOME (or LOCALAPPDATA on Windows)';

function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Nearest ancestor of `dir` that exists, so writability is judged without creating the state directory. */
function nearestExisting(dir: string): string {
  let cur = resolve(dir);
  for (;;) {
    try { statSync(cur); return cur; } catch { /* keep climbing */ }
    const up = dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
}

function writable(dir: string): boolean {
  const anchor = nearestExisting(dir);
  try {
    if (!statSync(anchor).isDirectory()) return false;
    const probe = join(anchor, `.arcfactory-doctor-${process.pid}.tmp`);
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch { return false; }
}

export function stateItem(repoRoot: string, resolved: Result<string>): DoctorItem {
  if (!resolved.ok) {
    return {
      id: 'state-dir', stage: 'state', status: 'blocked',
      message: `State directory cannot be resolved: ${resolved.errors.join('; ')}`,
      repair: `Set ${STATE_ENV} to a writable folder outside the repository.`,
    };
  }
  const dir = resolved.value;
  if (isInside(repoRoot, dir)) {
    return {
      id: 'state-dir', stage: 'state', status: 'blocked',
      message: `State directory ${dir} is inside the repository; private run state must live outside the maker's editable tree.`,
      repair: `Point ${STATE_ENV} at a folder outside the repository.`,
    };
  }
  if (!writable(dir)) {
    return {
      id: 'state-dir', stage: 'state', status: 'blocked', message: `State directory ${dir} is not writable.`,
      repair: `Make the folder writable or choose another location outside the repository via ${STATE_ENV}.`,
    };
  }
  return { id: 'state-dir', stage: 'state', status: 'ok', message: `State directory ${dir} is outside the repository and writable.` };
}
