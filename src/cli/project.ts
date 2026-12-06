import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProjectPolicy, RunEvent } from '../domain/types.ts';
import { loadPolicy, POLICY_FILE } from '../project/index.ts';
import { openRunStore, projectStateDir } from '../store/index.ts';
import type { RunStore } from '../store/index.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import { requireRepo } from './repo.ts';

export interface ProjectCtx { repoRoot: string; policy: ProjectPolicy; stateDir: string }

/** Repo root, validated recipe and private state directory for the project. Prints the failure and returns null otherwise. */
export async function loadProject(io: Io, stage: string): Promise<ProjectCtx | null> {
  const repoRoot = await requireRepo(io, stage);
  if (!repoRoot) return null;
  const policy = loadPolicy(repoRoot);
  if (!policy.ok) {
    const missing = !existsSync(join(repoRoot, '.arcfactory', 'project.json'));
    reportFailure(io, {
      error: policy.errors.join('; '), stage, workChanged: 'no',
      next: missing
        ? 'Run "arcfactory init --project <id> --arcstack <version>" to create the recipe (an existing file is never overwritten).'
        : `Fix the listed errors in ${POLICY_FILE}.`,
    });
    return null;
  }
  const dir = projectStateDir({ projectId: policy.value.projectId, repoRoot, env: io.env, platform: io.platform });
  if (!dir.ok) {
    reportFailure(io, { error: dir.errors.join('; '), stage, workChanged: 'no', next: 'Set LOCALAPPDATA (Windows) or XDG_STATE_HOME or HOME (elsewhere) so private state has a home outside the repository.' });
    return null;
  }
  // Destinations are repo-relative in the recipe; everything downstream compares absolute paths.
  const exportDestinations = policy.value.exportDestinations.map((d) => resolve(repoRoot, d));
  return { repoRoot, policy: { ...policy.value, exportDestinations }, stateDir: dir.value };
}

export const EVENT_LOG = 'events.jsonl';

/** True once a run has written anything to the private state directory. */
export function hasRunState(stateDir: string): boolean {
  return existsSync(join(stateDir, EVENT_LOG));
}

/** Opens the private store, which creates the state directory. Use `readEvents` for read-only commands. */
export function openStore(io: Io, ctx: ProjectCtx, stage: string): RunStore | null {
  const opened = openRunStore(ctx.stateDir, io.clock);
  if (opened.ok) return opened.value;
  reportFailure(io, { error: opened.errors.join('; '), stage, workChanged: 'unknown', next: `Inspect or move aside ${ctx.stateDir}, then run "arcfactory doctor".` });
  return null;
}

/** Run events for a read-only command: [] when no run has written state. Never creates the state directory. */
export function readEvents(io: Io, ctx: ProjectCtx, stage: string): RunEvent[] | null {
  if (!hasRunState(ctx.stateDir)) return [];
  const store = openStore(io, ctx, stage);
  if (!store) return null;
  const events = store.read();
  if (events.ok) return events.value;
  reportFailure(io, { error: events.errors.join('; '), stage, workChanged: 'no', next: `Do not edit ${join(ctx.stateDir, EVENT_LOG)}; restore it from backup or move it aside and start a new run.` });
  return null;
}
