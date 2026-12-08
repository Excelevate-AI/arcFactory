import type { Result } from '../domain/result.ts';
import type { Clock, ProjectPolicy } from '../domain/types.ts';
import { readMap } from '../plan/index.ts';
import { readApprovalLedger, signatureCheckFor } from '../policy/index.ts';
import type { SignatureCheck } from '../policy/index.ts';
import { describeRequirements, gatherRequirements, REQUIREMENTS_APPROVE, REQUIREMENTS_CHECK } from '../requirements/evidence.ts';
import { openApprovalVerifier, openRunLogReadOnly } from '../store/index.ts';
import type { DoctorItem } from './types.ts';

/**
 * The requirements ledger, reported and never enforced here (like the boundary): present only when the project map opts in, so a project that
 * does not use the ledger sees no change in doctor. Read-only: it never creates the state directory, a key or an event. `ok` when the owner's
 * signed approval matches the file's current content; `warn` otherwise, with the one repair. Never `blocked` and never `blocksMaker`: `run`
 * and `resume` refuse by themselves when a maker is about to start, so doctor must not stop an unrelated run from being admitted.
 */
export async function requirementsItem(opts: { policy: ProjectPolicy; repoRoot: string; stateDir: Result<string>; clock: Clock }): Promise<DoctorItem | null> {
  const map = await readMap(opts.repoRoot);
  if (!map.ok || map.value.requirements === undefined) return null;
  const closed: SignatureCheck = () => false;
  closed.keyFingerprint = null;
  let check = closed;
  let events: Parameters<typeof readApprovalLedger>[0] = [];
  let note = '';
  if (opts.stateDir.ok) {
    const verify = openApprovalVerifier({ stateDir: opts.stateDir.value });
    if (verify.ok) check = signatureCheckFor(verify.value);
    else note = ` (no approval can be verified: ${verify.errors.join('; ')})`;
    const log = openRunLogReadOnly(opts.stateDir.value, opts.clock).read();
    if (log.ok) events = log.value;
    else note = ` (the run log cannot be read: ${log.errors.join('; ')})`;
  } else {
    note = ' (the private state directory is not available, so no approval can be read)';
  }
  const ledger = readApprovalLedger(events, check);
  const evidence = gatherRequirements({ map: map.value, repoRoot: opts.repoRoot, checks: opts.policy.checks, ledger });
  const view = describeRequirements(evidence ?? undefined);
  if (view.state === 'approved') return { id: 'requirements', stage: 'project', status: 'ok', message: view.line };
  const path = map.value.requirements.file;
  const repair = view.state === 'not_approved' || view.state === 'stale' || view.state === 'forged'
    ? `Review ${path}, then run "${REQUIREMENTS_APPROVE}" as the owner. No maker starts until a signed approval of its current content exists.`
    : `Run "${REQUIREMENTS_CHECK}" for the exact repair of each problem, then approve the requirements.`;
  return { id: 'requirements', stage: 'project', status: 'warn', message: `${view.line}${note}`, repair };
}
