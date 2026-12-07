import { execRunner } from '../bridge/index.ts';
import type { RoleRunner } from '../bridge/index.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import type { ProjectCtx } from './project.ts';

export interface ResolvedRunner { runner: RoleRunner; describe: string }

/** The injected runner, else the recipe's `runner` through `execRunner`. Prints the exact repair when neither exists. */
export function resolveRunner(io: Io, ctx: ProjectCtx, stage: string): ResolvedRunner | null {
  if (io.runner) return { runner: io.runner(ctx.policy, { repoRoot: ctx.repoRoot }), describe: 'injected by the caller' };
  const cfg = ctx.policy.runner;
  if (cfg) {
    return {
      runner: execRunner(cfg.command, cfg.args, { cwd: ctx.repoRoot, ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}) }),
      describe: [cfg.command, ...cfg.args].join(' '),
    };
  }
  reportFailure(io, {
    error: 'no role runner is configured', stage, workChanged: 'no',
    next: 'Add "runner": {"command": "<executable>", "args": ["<script>"]} to .arcfactory/project.json; it must speak the arcStack bridge contract.',
  });
  return null;
}
