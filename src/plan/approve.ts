import type { Iso, ProjectMap } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { validateMap } from './validate.ts';

export interface ApprovalGrant {
  approver: string;
  at: Iso;
  approvalId: string;
  /** Extra people allowed to approve besides the owners named on slices. */
  allowedApprovers?: string[];
}

/** AF-009: a map is approved only when its approval names the CURRENT revision. */
export function isApproved(map: ProjectMap): boolean {
  return map.approval !== null && map.approval.planRevision === map.revision;
}

/** Records the named owner's approval of this exact revision. Only a valid map can be approved. */
export function approveMap(map: ProjectMap, grant: ApprovalGrant): Result<ProjectMap> {
  const valid = validateMap(map);
  if (!valid.ok) return valid;
  const m = valid.value;
  const errors: string[] = [];
  if (grant.approver.trim() === '') errors.push('approver must be named');
  if (grant.approvalId.trim() === '') errors.push('approvalId must be non-empty');
  const owners = [...new Set(m.slices.map((s) => s.owner))];
  const allowed = new Set([...owners, ...(grant.allowedApprovers ?? [])]);
  if (grant.approver.trim() !== '' && !allowed.has(grant.approver)) {
    errors.push(`approver "${grant.approver}" is not a named owner of this map (owners: ${owners.join(', ')})`);
  }
  if (isApproved(m) && m.approval) {
    errors.push(`revision ${m.revision} is already approved by ${m.approval.approver} (${m.approval.approvalId})`);
  }
  if (errors.length > 0) return fail(...errors);
  return ok({ ...m, approval: { approvalId: grant.approvalId, approver: grant.approver, planRevision: m.revision, at: grant.at } });
}

/**
 * AF-009 maker gate. Rule:
 *  - Product size: maker launch requires an approval whose planRevision equals the current revision.
 *    Without it the map may only be drafted or researched, never built.
 *  - Spike, Feature and every other size: the map may launch from an approved map or from a scoped brief-only map
 *    (no approval) as long as it validates, i.e. every slice has explicit allowedPaths and source-linked acceptance checks.
 *  - Always: the slice must exist, not be done, and have all its dependencies done.
 * Never throws; returns every reason the launch is refused.
 */
export function canLaunchMaker(map: ProjectMap, sliceId: string, doneSliceIds: readonly string[]): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const valid = validateMap(map);
  if (!valid.ok) reasons.push(...valid.errors);
  if (map.size === 'product' && !isApproved(map)) {
    reasons.push(`product plan revision ${map.revision} is not approved; drafting and research only`);
  }
  const slice = map.slices.find((s) => s.id === sliceId);
  if (!slice) {
    reasons.push(`unknown slice ${sliceId}`);
  } else {
    const done = new Set(doneSliceIds);
    if (done.has(sliceId)) reasons.push(`slice ${sliceId} is already done`);
    const unmet = slice.dependsOn.filter((d) => !done.has(d));
    if (unmet.length > 0) reasons.push(`slice ${sliceId} is blocked by unmet dependencies: ${unmet.join(', ')}`);
  }
  return { allowed: reasons.length === 0, reasons };
}
