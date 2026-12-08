// Where the lens finds the repository and where its derived index lives, for the `lens` command. Resolving a location reads (the recipe, when
// there is one) and computes a path; it creates nothing. Only `lens build` ever writes, and only to the path computed here.
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadPolicy } from '../project/index.ts';
import { projectStateDir } from '../store/state-dir.ts';
import type { Io } from './io.ts';

/** The work tree root that holds `io.cwd`, found by walking up to a `.git` entry (a directory, or the file a linked worktree has). No process is started. */
export function findWorkTreeRoot(cwd: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    try {
      lstatSync(join(dir, '.git'));
      try { return realpathSync.native(dir); } catch { return dir; }
    } catch { /* keep walking */ }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Project id used when the repository has no valid recipe yet: the index is a derived cache and needs a state directory, not an enrolled project. */
export const FALLBACK_PROJECT_ID = 'lens';

export interface LensLocation { stateDir: string; indexPath: string; projectId: string; fromRecipe: boolean }

/**
 * `<state dir>/lens/index.json`, in the project's private state directory outside the repository (the same place run state lives). Derived
 * caches never go inside the work tree: a file under `.arcfactory/` there would make the tree dirty, which `enroll` refuses and a run's base
 * fingerprint notices. Without a valid recipe the id `lens` is used, so the cache has a home without enrolling anything.
 */
export function lensLocation(io: Io, root: string): { ok: true; value: LensLocation } | { ok: false; error: string } {
  const recipe = existsSync(join(root, '.arcfactory', 'project.json')) ? loadPolicy(root) : null;
  const fromRecipe = recipe !== null && recipe.ok;
  const projectId = recipe !== null && recipe.ok ? recipe.value.projectId : FALLBACK_PROJECT_ID;
  const dir = projectStateDir({ projectId, repoRoot: root, env: io.env, platform: io.platform });
  if (!dir.ok) return { ok: false, error: dir.errors.join('; ') };
  return { ok: true, value: { stateDir: dir.value, indexPath: join(dir.value, 'lens', 'index.json'), projectId, fromRecipe } };
}
