import { runnerDigest } from '../boundary/digest.ts';
import { BOUNDARY_REPAIR, describeEvidence, describeRequirement, gatherBoundary } from '../boundary/enforce.ts';
import type { Result } from '../domain/result.ts';
import type { Clock, ProjectPolicy } from '../domain/types.ts';
import { openApprovalVerifier, openRunLogReadOnly } from '../store/index.ts';
import type { DoctorItem } from './types.ts';

/**
 * ADR-004: the boundary receipt for the runner this project would use, reported and never enforced here. Read-only (it never creates the
 * state directory, a key or an event). `ok` when a current passing receipt covers the exact runner digest; `warn` when not, with the repair.
 * Never `blocked` and never `blocksMaker`: enforcement happens when a maker is about to start (a guided run on a fictional or undeclared
 * repository needs no receipt), so doctor must not stop that run from being admitted.
 */
export function boundaryItem(opts: { policy: ProjectPolicy; repoRoot: string; stateDir: Result<string>; env: Record<string, string | undefined>; platform: string; clock: Clock; runnerInjected: boolean }): DoctorItem | null {
  if (!opts.stateDir.ok) return null;
  const required = describeRequirement(opts.policy.repositoryClass);
  const warn = (what: string): DoctorItem => ({ id: 'boundary', stage: 'runner', status: 'warn', message: `Boundary ${what} ${required}`, repair: `Run "${BOUNDARY_REPAIR}" to measure the configured maker runner (it executes the runner once). A receipt is a measurement of one configuration, not a guarantee.` });
  const verify = openApprovalVerifier({ stateDir: opts.stateDir.value });
  const log = openRunLogReadOnly(opts.stateDir.value, opts.clock).read();
  if (!verify.ok) return warn(`not verified: no receipt can be checked (${verify.errors.join('; ')}).`);
  if (!log.ok) return warn(`not verified: the run log cannot be read (${log.errors.join('; ')}).`);
  const evidence = gatherBoundary({
    events: log.value, projectId: opts.policy.projectId, runnerDigest: runnerDigest(opts.policy.runner, opts.platform, { cwd: opts.repoRoot, env: opts.env }),
    now: opts.clock.now(), verify: verify.value, runnerInjected: opts.runnerInjected,
  });
  if (evidence.verified) return { id: 'boundary', stage: 'runner', status: 'ok', message: `Boundary ${describeEvidence(evidence)}. ${required}` };
  return warn(`${describeEvidence(evidence)}. ${evidence.detail}`);
}
