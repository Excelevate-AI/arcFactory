import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

export interface StateDirInput {
  projectId: string;
  repoRoot: string;
  /** Overrides the arcfactory data root (the directory that holds `projects/`). */
  userDataDir?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  /**
   * Resolves symlinks/junctions of one existing path; throws when it does not exist. Called on the deepest existing
   * ancestor of the repo and of the state dir. Defaults to `fs.realpathSync` when `platform` is the host platform,
   * otherwise nothing is resolved (the directories are only compared as strings).
   */
  realpath?: (p: string) => string;
}

function slugOf(projectId: string): string {
  const s = projectId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return s || 'project';
}

/**
 * The arcfactory data root: the directory that holds `projects/` and the other user-level files (boundary reports, snags). Pure.
 * Windows: %LOCALAPPDATA%\arcfactory; elsewhere $XDG_STATE_HOME or ~/.local/state, then /arcfactory.
 */
export function userDataRoot(input: { env?: Record<string, string | undefined>; platform?: string } = {}): Result<string> {
  const env = input.env ?? process.env;
  const win = (input.platform ?? process.platform) === 'win32';
  const p = win ? path.win32 : path.posix;
  if (win) {
    const local = env.LOCALAPPDATA ?? (env.USERPROFILE ? p.join(env.USERPROFILE, 'AppData', 'Local') : undefined);
    if (!local) return fail('cannot locate the state directory: LOCALAPPDATA and USERPROFILE are unset');
    return ok(p.join(local, 'arcfactory'));
  }
  const base = env.XDG_STATE_HOME || (env.HOME ? p.join(env.HOME, '.local', 'state') : undefined);
  if (!base) return fail('cannot locate the state directory: XDG_STATE_HOME and HOME are unset');
  return ok(p.join(base, 'arcfactory'));
}

/**
 * Project-scoped private state directory, always outside the repo. Pure: nothing is created or read.
 * Windows: %LOCALAPPDATA%\arcfactory; elsewhere $XDG_STATE_HOME or ~/.local/state, then /arcfactory/projects/<slug>-<hash>.
 */
export function projectStateDir(input: StateDirInput): Result<string> {
  const env = input.env ?? process.env;
  const win = (input.platform ?? process.platform) === 'win32';
  const p = win ? path.win32 : path.posix;

  if (input.projectId.trim() === '') return fail('projectId must not be empty');
  if (!p.isAbsolute(input.repoRoot)) return fail(`repoRoot must be an absolute path: ${input.repoRoot}`);
  const repoRoot = p.resolve(input.repoRoot);

  let root = input.userDataDir;
  if (root === undefined) {
    const found = userDataRoot({ env, platform: input.platform });
    if (!found.ok) return found;
    root = found.value;
  }
  if (!p.isAbsolute(root)) return fail(`state directory root must be an absolute path: ${root}`);

  // Case-insensitive hosts must not split one repo into two state dirs.
  const identity = win ? repoRoot.toLowerCase() : repoRoot;
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 8);
  const dir = p.join(p.resolve(root), 'projects', `${slugOf(input.projectId)}-${hash}`);

  const rel = p.relative(win ? repoRoot.toLowerCase() : repoRoot, win ? dir.toLowerCase() : dir);
  if (rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel))) {
    return fail(`state directory ${dir} is inside the repo ${repoRoot}; private run state must live outside the maker's editable tree`);
  }

  // A symlink or junction can still lead the string-outside directory into the repo (or the repo into it).
  const realpath = input.realpath ?? ((input.platform ?? process.platform) === process.platform ? realpathSync : undefined);
  if (realpath) {
    const realRepo = realResolve(p, repoRoot, realpath);
    const realDir = realResolve(p, dir, realpath);
    if (isInside(p, realRepo, realDir, win)) {
      return fail(`state directory ${dir} resolves inside the repo (${realDir} is under ${realRepo}); private run state must live outside the maker's editable tree`);
    }
  }
  return ok(dir);
}

type PathApi = typeof path.posix;

function isInside(p: PathApi, outer: string, inner: string, win: boolean): boolean {
  const rel = p.relative(win ? outer.toLowerCase() : outer, win ? inner.toLowerCase() : inner);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}

/** realpath of the deepest existing ancestor, plus the not-yet-existing rest. */
function realResolve(p: PathApi, target: string, realpath: (x: string) => string): string {
  const tail: string[] = [];
  let cur = target;
  for (;;) {
    try {
      return p.join(realpath(cur), ...tail);
    } catch {
      const parent = p.dirname(cur);
      if (parent === cur) return target;
      tail.unshift(p.basename(cur));
      cur = parent;
    }
  }
}
