import { canLaunchMaker, buildBrief, planApprovalState } from '../plan/index.ts';
import { relevantCheckIds } from '../plan/checks.ts';
import { decideBoundary } from '../boundary/enforce.ts';
import { decideRequirements } from '../requirements/evidence.ts';
import { validateMap } from '../plan/index.ts';
import { classifyRisk, requireDecision } from '../policy/index.ts';
import type { RiskResult } from '../policy/index.ts';
import { resolveCheck } from '../checks/index.ts';
import { digestOf } from '../domain/digest.ts';
import type { AcceptanceItem, Brief, CheckDefinition, ProjectPolicy, Slice, StopReason } from '../domain/types.ts';
import type { ControllerDeps } from './types.ts';

/** A scope the controller froze at admission (AF-011). Copies, so later mutation of the inputs cannot change a run. */
export interface FrozenScope {
  slice: Slice;
  acceptance: AcceptanceItem[];
  checks: CheckDefinition[];
  brief: Brief;
  base: string;
  planRevision: number;
  limits: { maxAttempts: number; maxRepeatedFindings: number; sliceWallClockMs: number };
  digest: string;
}

export type Admission =
  | { ok: true; frozen: FrozenScope; risk: RiskResult }
  | { ok: false; stopReason: StopReason; reasons: string[]; decisions: Array<{ action: string; target: string; summary: string }> };

export { relevantCheckIds };

function scopeParts(deps: ControllerDeps, sliceId: string) {
  const slice = deps.map.slices.find((s) => s.id === sliceId);
  if (!slice) return undefined;
  const acceptance = deps.map.acceptance.filter((a) => slice.acceptanceIds.includes(a.id));
  const checkIds = relevantCheckIds(slice, deps.map.acceptance);
  const checks = checkIds.map((id) => deps.policy.checks.find((c) => c.id === id)).filter((c): c is CheckDefinition => c !== undefined);
  return { slice, acceptance, checks };
}

function digestScope(parts: NonNullable<ReturnType<typeof scopeParts>>, brief: unknown, base: string, deps: ControllerDeps): string {
  const p: ProjectPolicy = deps.policy;
  return digestOf({
    brief, base, planRevision: deps.map.revision, owner: parts.slice.owner, allowedPaths: parts.slice.allowedPaths,
    allowedData: parts.slice.allowedData, acceptance: parts.acceptance, checks: parts.checks.map((c) => digestOf(c)),
    limits: { maxAttempts: p.maxAttempts, maxRepeatedFindings: p.maxRepeatedFindings, sliceWallClockMs: p.sliceWallClockMs },
  });
}

/** Digest of the scope as the live inputs describe it now; compare with `FrozenScope.digest` to detect mid-run mutation. */
export function liveScopeDigest(deps: ControllerDeps, sliceId: string, base: string): string {
  const parts = scopeParts(deps, sliceId);
  if (!parts) return 'slice-missing';
  const brief = buildBrief({ goal: parts.slice.goal, constraints: deps.map.constraints, definitionOfDone: parts.acceptance.map((a) => a.text) });
  return digestScope(parts, brief.ok ? brief.value : brief.errors, base, deps);
}

const refuse = (stopReason: StopReason, reasons: string[], decisions: Array<{ action: string; target: string; summary: string }> = []): Admission =>
  ({ ok: false, stopReason, reasons, decisions });

/** AF-005/006/009/011/012: every reason a slice may not start, decided before any workspace or maker exists. */
export function admit(deps: ControllerDeps, sliceId: string, doneSliceIds: readonly string[]): Admission {
  const { map, policy } = deps;
  const records = deps.planApprovals ?? [];
  const plan = map.size === 'product' ? planApprovalState(map, records) : null;
  if (plan && !plan.approved) {
    return refuse('plan_not_approved', [`product plan revision ${map.revision} is not approved; drafting and research only`, `${plan.reason}; the owner approves it with "arcfactory plan approve --as <Name>"`]);
  }
  // The requirements ledger (opt-in): a map that names a requirements file launches a maker only with a signed approval of its CURRENT content. Decided
  // here from the map itself; the caller only supplies evidence, and supplying none is treated as having none.
  const requirements = decideRequirements({ map, checks: policy.checks, evidence: deps.requirements });
  if (!requirements.allowed) return refuse('requirements_not_approved', [requirements.error, requirements.repair]);
  // ADR-004 conditions 2 and 3: a run that needs a boundary receipt and cannot show one starts no maker. Decided here from the controller's own
  // mode and the policy's repository class; the caller only supplies evidence, and supplying none is treated as having none.
  const boundary = decideBoundary({ mode: deps.mode, repositoryClass: policy.repositoryClass, evidence: deps.boundary });
  if (!boundary.allowed) return refuse('boundary_not_verified', [boundary.error, boundary.repair]);
  const valid = validateMap(map);
  if (!valid.ok) return refuse('scope_unresolved', valid.errors);
  const launch = canLaunchMaker(map, sliceId, doneSliceIds, records);
  if (!launch.allowed) return refuse('blocked', launch.reasons);
  const parts = scopeParts(deps, sliceId)!;
  const { slice } = parts;

  const missing = requireDecision({
    scope: slice.allowedPaths.map((p) => p.trim()).filter(Boolean).join(', '),
    approvalOwner: slice.owner,
    dataPermission: slice.allowedData.length > 0 ? slice.allowedData.join(', ') : 'repository only',
    testableOutcome: parts.acceptance.map((a) => a.text.trim()).filter(Boolean).join('; '),
  });
  if (!missing.ok) {
    return refuse('scope_unresolved', missing.errors, missing.errors.map((e) => ({ action: 'provide_decision', target: e, summary: `${e} for slice ${slice.id}` })));
  }

  const unresolved = relevantCheckIds(slice, map.acceptance).flatMap((id) => { const r = resolveCheck(policy, id); return r.ok ? [] : r.errors; });
  if (unresolved.length === 0 && !parts.checks.some((c) => c.required)) unresolved.push(`slice ${slice.id} has no required check in the project policy`);
  if (unresolved.length > 0) {
    return refuse('scope_unresolved', unresolved, unresolved.map((e) => ({ action: 'provide_decision', target: e, summary: `${e}; the owner must configure it` })));
  }

  const risk = classifyRisk({
    text: [slice.title, slice.goal, ...parts.acceptance.map((a) => a.text)].join('\n'),
    changedPaths: slice.allowedPaths, requestedSize: map.size, job: map.job,
  });
  if (risk.size !== map.size) {
    return refuse('blocked', [
      `slice ${slice.id} raises size from ${map.size} to ${risk.size}; this needs a new plan revision`,
      ...risk.triggers,
    ]);
  }

  const brief = buildBrief({ goal: slice.goal, constraints: map.constraints, definitionOfDone: parts.acceptance.map((a) => a.text) });
  if (!brief.ok) {
    return refuse('scope_unresolved', brief.errors, brief.errors.map((e) => ({ action: 'provide_decision', target: e, summary: e })));
  }
  const frozen: FrozenScope = {
    slice: structuredClone(slice), acceptance: structuredClone(parts.acceptance), checks: structuredClone(parts.checks),
    brief: brief.value, base: '', planRevision: map.revision,
    limits: { maxAttempts: policy.maxAttempts, maxRepeatedFindings: policy.maxRepeatedFindings, sliceWallClockMs: policy.sliceWallClockMs },
    digest: '',
  };
  return { ok: true, frozen, risk };
}

/** Finish freezing once the base revision is known. */
export function freezeAt(deps: ControllerDeps, frozen: FrozenScope, base: string): FrozenScope {
  return { ...frozen, base, digest: liveScopeDigest(deps, frozen.slice.id, base) };
}
