import type { Approval, Iso } from '../domain/types.ts';
import { verifyApproval } from '../policy/index.ts';

/**
 * Asks the policy module whether `name` may be an approver, so the CLI never keeps its own list of
 * non-human names. Returns the refusal, or null when the name is acceptable.
 */
export function approverProblem(name: string, now: Iso): string | null {
  const probe: Approval = {
    id: 'probe', approver: name, action: 'probe', target: 'probe', scope: 'probe', runId: 'probe',
    grantedAt: now, expiresAt: new Date(Date.parse(now) + 3_600_000).toISOString(),
  };
  const r = verifyApproval(probe, { action: 'probe', target: 'probe', scope: 'probe' }, { now, runId: 'probe' });
  if (r.ok || !r.errors.some((e) => e.includes('no named human approver'))) return null;
  return `approver "${name}" is not a named human; agent, maker, checker, controller and model names cannot approve. Use your own name with --as.`;
}
