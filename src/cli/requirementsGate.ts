import type { ApprovalLedger } from '../policy/index.ts';
import type { ProjectMap } from '../domain/types.ts';
import { decideRequirements, gatherRequirements } from '../requirements/evidence.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import type { ProjectCtx } from './project.ts';

/**
 * What the project's files and signed records say about the requirements ledger right now, or undefined when the map does not opt in.
 * Read-only: reads the requirements file and the ledger already verified by the caller; writes nothing.
 */
export function requirementsEvidenceFor(ctx: ProjectCtx, map: ProjectMap, ledger: ApprovalLedger): RequirementsEvidence | undefined {
  return gatherRequirements({ map, repoRoot: ctx.repoRoot, checks: ctx.policy.checks, ledger }) ?? undefined;
}

/**
 * Stops a launch (`run`, `resume`) on a map that opts in to the requirements ledger when the requirements are not approved for their current
 * content: prints the NFR-08 failure with the exact reason and repair and returns true. Nothing has started and nothing was written
 * (workChanged: no). The controller refuses the same way when a caller reaches it without this check; this gives the owner the repair first.
 */
export function refusedForRequirements(io: Io, ctx: ProjectCtx, map: ProjectMap, evidence: RequirementsEvidence | undefined, stage: string): boolean {
  const d = decideRequirements({ map, checks: ctx.policy.checks, evidence });
  if (d.allowed) return false;
  reportFailure(io, { error: d.error, stage, workChanged: 'no', next: d.repair });
  return true;
}
