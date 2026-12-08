import { boundaryNeed, decideBoundary, describeEvidence, gatherBoundary } from '../boundary/enforce.ts';
import type { BoundaryEvidence } from '../boundary/enforce.ts';
import { runnerDigest } from '../boundary/digest.ts';
import type { Mode, RunEvent } from '../domain/types.ts';
import { openApprovalVerifier } from '../store/index.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import type { ProjectCtx } from './project.ts';

/**
 * What the project log says about the runner this command would use right now: the digest is computed exactly the way `boundary-check`
 * computes it (the recipe's runner, this platform, the repository as the working directory), and the injected test seam is the one runner
 * allowed to be satisfied by a simulated-double receipt. Read-only: never creates a key, a directory or an event.
 */
export function boundaryEvidenceFor(io: Io, ctx: ProjectCtx, events: readonly RunEvent[]): BoundaryEvidence {
  const verify = openApprovalVerifier({ stateDir: ctx.stateDir });
  if (!verify.ok) return { verified: false, reason: 'none', detail: `no boundary receipt can be verified: ${verify.errors.join('; ')}` };
  return gatherBoundary({
    events, projectId: ctx.policy.projectId, runnerDigest: runnerDigest(ctx.policy.runner, io.platform, { cwd: ctx.repoRoot, env: io.env }),
    now: io.clock.now(), verify: verify.value, runnerInjected: io.runner !== undefined,
  });
}

/**
 * Stops a launch (`run`, `resume`) whose mode and repository class need a boundary receipt that is not there: prints the NFR-08 failure with
 * the exact reason and repair, and returns true. Nothing has started and nothing was written (workChanged: no). The controller refuses the
 * same way when a caller reaches it without this check; this one gives the owner the repair before any confirmation prompt.
 */
export function refusedForBoundary(io: Io, ctx: ProjectCtx, mode: Mode, evidence: BoundaryEvidence, stage: string): boolean {
  const d = decideBoundary({ mode, repositoryClass: ctx.policy.repositoryClass, evidence });
  if (d.allowed) return false;
  reportFailure(io, { error: d.error, stage, workChanged: 'no', next: d.repair });
  return true;
}

/** The lines the confirmation text carries before the typed "yes": the boundary state, and whether this run needed it. */
export function boundaryConfirmationLines(ctx: ProjectCtx, mode: Mode, evidence: BoundaryEvidence): string[] {
  const need = boundaryNeed(mode, ctx.policy.repositoryClass);
  const state = `Boundary: ${describeEvidence(evidence)}`;
  if (evidence.verified) return [state];
  return [state, need.required
    ? `Boundary required for this run: yes (${need.because}).`
    : `Boundary required for this run: no (${need.because}). The maker runs with your user permissions; arcFactory has not measured containment (ADR-004).`];
}
