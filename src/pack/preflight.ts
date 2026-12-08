// The check made before anything starts: can the briefs of the first attempt be built at all in this budget? Shared by the controller and
// the CLI so both refuse for the same reason in the same words.
import type { ProjectMap, ProjectPolicy, RunEvent } from '../domain/types.ts';
import { buildPack } from './build.ts';
import { gatherInputs } from './gather.ts';
import type { RequirementsSource, Scope } from './gather.ts';

export interface PreflightArgs {
  map: ProjectMap;
  policy: ProjectPolicy;
  events: readonly RunEvent[];
  sliceId: string;
  budget: number;
  /** The revision the run would start from (its length stands in for the checker's candidate head). */
  base: string;
  /** The frozen scope of a run that has one. Absent: derived from the map and the recipe, as admission does. */
  scope?: Scope;
  requirements?: RequirementsSource;
}

/**
 * The maker pack of a first attempt, and the checker pack for a candidate with a head of the same length and no changed paths, must fit.
 * A checker pack for a real candidate is larger only by its changed paths and guard flags, so this is a floor, not a guarantee: if the real
 * one does not fit, the run stops blocked at that point, before the checker is launched. Returns null when both fit, else the reason and, when it is a budget shortfall, the smallest budget that would do.
 */
export function preflightPack(a: PreflightArgs): { reason: string; minimum?: number } | null {
  for (const role of ['maker', 'checker'] as const) {
    const gathered = gatherInputs({
      map: a.map, policy: a.policy, events: a.events, sliceId: a.sliceId, role,
      ...(a.scope ? { scope: a.scope } : {}), ...(a.requirements ? { requirements: a.requirements } : {}),
      ...(role === 'checker' ? { candidate: { base: a.base, head: 'x'.repeat(a.base.length), changedPaths: [] }, guard: { flagged: false, paths: [], weakened: [], reviewPaths: [] } } : {}),
    });
    if (!gathered.ok) return { reason: gathered.errors.join('; ') };
    const built = buildPack(gathered.value, { role, bytes: a.budget });
    if (!built.ok) return { reason: built.errors.join('; '), ...(built.shortfall ? { minimum: built.shortfall.minimum } : {}) };
  }
  return null;
}
