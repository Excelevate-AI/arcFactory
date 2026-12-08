import type { ProjectMap, RunEvent } from '../domain/types.ts';
import { PACK_BUDGET, preflightPack, requirementsSource } from '../pack/index.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import { headSha } from '../workspace/index.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import type { ProjectCtx } from './project.ts';

/**
 * Stops a launch (`run`) when the binding sections of the first attempt's briefs cannot fit the project's context budget: prints the NFR-08
 * failure with the exact minimum and the repair and returns true. Nothing has started and nothing was written (workChanged: no). The controller
 * refuses the same way when a caller reaches it without this check; this gives the owner the repair first, before any prompt.
 */
export async function refusedForPack(io: Io, ctx: ProjectCtx, map: ProjectMap, events: readonly RunEvent[], sliceId: string, evidence: RequirementsEvidence | undefined, stage: string): Promise<boolean> {
  let base: string;
  try { base = await headSha(ctx.repoRoot); } catch { return false; /* no readable HEAD: the controller says so in its own words */ }
  const refusal = preflightPack({
    map, policy: ctx.policy, events, sliceId, budget: ctx.policy.contextBudgetBytes ?? PACK_BUDGET.default, base,
    requirements: requirementsSource(evidence, map, ctx.repoRoot),
  });
  if (refusal === null) return false;
  const { reason, minimum } = refusal;
  reportFailure(io, {
    error: reason, stage, workChanged: 'no',
    next: minimum !== undefined && minimum <= PACK_BUDGET.max
      ? `Raise contextBudgetBytes in .arcfactory/project.json to at least ${minimum}; "arcfactory pack ${sliceId}" previews the result.`
      : 'Shorten the slice text, its acceptance items or its checks in the map; "arcfactory pack <sliceId>" previews the result.',
  });
  return true;
}
