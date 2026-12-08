import type { Iso, ProjectMap } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { digestOf } from '../domain/digest.ts';
import type { PlanApprovalRecord } from '../policy/index.ts';
import { validateMap } from './validate.ts';

export interface ApprovalGrant {
  approver: string;
  at: Iso;
  approvalId: string;
  /** Extra people allowed to approve besides the owners named on slices. */
  allowedApprovers?: string[];
}

/** Digest of everything a plan approval covers: the whole map except its own `approval` block. Any edit to it voids the approval. */
export function mapContentDigest(map: ProjectMap): string {
  const { approval: _block, ...content } = map;
  return digestOf(content);
}

/** The record `plan approve` signs for this exact map content. */
export function approvalRecordFor(map: ProjectMap, grant: ApprovalGrant): PlanApprovalRecord {
  return { projectId: map.projectId, revision: map.revision, approver: grant.approver, approvalId: grant.approvalId, at: grant.at, mapDigest: mapContentDigest(map) };
}

export type PlanApprovalState = { approved: true; record: PlanApprovalRecord } | { approved: false; reason: string };

/**
 * N12, the one question the rest of the system asks: is THIS map, at this revision and with exactly this content, approved?
 * It is, only when `records` (the signed `plan.approved` records the ledger believes; `ApprovalLedger.planApprovals`) holds one
 * for this project, this revision and this content digest. The `approval` block inside map.json is display only and never
 * consulted here: anyone who can edit the file can write it, nobody without the approval key can write a record.
 * When it is not approved, `reason` says exactly why (it never says what to run; callers add the repair).
 */
export function planApprovalState(map: ProjectMap, records: readonly PlanApprovalRecord[]): PlanApprovalState {
  const digest = mapContentDigest(map);
  const mine = records.filter((r) => r.projectId === map.projectId);
  const exact = mine.find((r) => r.revision === map.revision && r.mapDigest === digest);
  if (exact) return { approved: true, record: exact };
  const sameRevision = mine.filter((r) => r.revision === map.revision);
  if (sameRevision.length > 0) {
    return { approved: false, reason: `map.json changed after revision ${map.revision} was approved (its content no longer matches the signed approval ${sameRevision[sameRevision.length - 1]!.approvalId})` };
  }
  const block = map.approval;
  if (block) {
    return { approved: false, reason: `map.json carries an approval block (by ${block.approver}, ${block.approvalId}) but no signed approval record matches revision ${map.revision}; the block is display only and approves nothing` };
  }
  if (mine.length > 0) {
    return { approved: false, reason: `the signed approval is for revision ${mine[mine.length - 1]!.revision}, not ${map.revision}` };
  }
  return { approved: false, reason: `plan revision ${map.revision} has no signed approval` };
}

export function isApproved(map: ProjectMap, records: readonly PlanApprovalRecord[]): boolean {
  return planApprovalState(map, records).approved;
}

/** Records the named owner's approval of this exact revision. Only a valid map can be approved. */
export function approveMap(map: ProjectMap, grant: ApprovalGrant, existing: readonly PlanApprovalRecord[] = []): Result<ProjectMap> {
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
  const already = planApprovalState(m, existing);
  if (already.approved) {
    errors.push(`revision ${m.revision} is already approved by ${already.record.approver} (${already.record.approvalId})`);
  }
  if (errors.length > 0) return fail(...errors);
  return ok({ ...m, approval: { approvalId: grant.approvalId, approver: grant.approver, planRevision: m.revision, at: grant.at } });
}

/**
 * AF-009 maker gate. Rule:
 *  - Product size: maker launch requires a signed approval record (N12) for this exact revision and content.
 *    Without it the map may only be drafted or researched, never built.
 *  - Spike, Feature and every other size: the map may launch from an approved map or from a scoped brief-only map
 *    (no approval) as long as it validates, i.e. every slice has explicit allowedPaths and source-linked acceptance checks.
 *  - Always: the slice must exist, not be done, and have all its dependencies done.
 * Never throws; returns every reason the launch is refused.
 */
export function canLaunchMaker(map: ProjectMap, sliceId: string, doneSliceIds: readonly string[], records: readonly PlanApprovalRecord[]): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const valid = validateMap(map);
  if (!valid.ok) reasons.push(...valid.errors);
  if (map.size === 'product' && !isApproved(map, records)) {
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
