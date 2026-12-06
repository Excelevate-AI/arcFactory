import { FACTORY_JOBS, SIZE_ORDER } from '../domain/types.ts';
import type { AcceptanceItem, ApprovalRef, ProjectMap, Slice } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { findCycles } from './graph.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const NOT_APPLICABLE = /^not_applicable:\s*\S/;

function dupes(ids: string[]): string[] {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const id of ids) (seen.has(id) ? out : seen).add(id);
  return [...out];
}

function parseSlice(raw: unknown, index: number, errors: string[]): Slice | undefined {
  if (!isObj(raw)) { errors.push(`slices[${index}] must be an object`); return undefined; }
  const label = nonEmpty(raw.id) ? `slice ${raw.id}` : `slices[${index}]`;
  const before = errors.length;
  if (!nonEmpty(raw.id)) errors.push(`${label}: id must be a non-empty string`);
  for (const f of ['title', 'goal', 'owner'] as const) {
    if (!nonEmpty(raw[f])) errors.push(`${label}: ${f} must be a non-empty string`);
  }
  for (const f of ['dependsOn', 'acceptanceIds', 'allowedPaths', 'allowedData', 'checkIds'] as const) {
    if (!strs(raw[f])) errors.push(`${label}: ${f} must be an array of strings`);
  }
  if (errors.length > before) return undefined;
  return {
    id: raw.id as string, title: raw.title as string, goal: raw.goal as string,
    dependsOn: [...(raw.dependsOn as string[])], acceptanceIds: [...(raw.acceptanceIds as string[])],
    allowedPaths: [...(raw.allowedPaths as string[])], allowedData: [...(raw.allowedData as string[])],
    checkIds: [...(raw.checkIds as string[])], owner: raw.owner as string,
  };
}

function parseAcceptance(raw: unknown, index: number, errors: string[]): AcceptanceItem | undefined {
  if (!isObj(raw)) { errors.push(`acceptance[${index}] must be an object`); return undefined; }
  const label = nonEmpty(raw.id) ? `acceptance ${raw.id}` : `acceptance[${index}]`;
  const before = errors.length;
  if (!nonEmpty(raw.id)) errors.push(`${label}: id must be a non-empty string`);
  if (!nonEmpty(raw.text)) errors.push(`${label}: text must be a non-empty string`);
  if (!strs(raw.checkIds)) errors.push(`${label}: checkIds must be an array of strings`);
  if (errors.length > before) return undefined;
  return { id: raw.id as string, text: raw.text as string, checkIds: [...(raw.checkIds as string[])] };
}

function parseApproval(raw: unknown, errors: string[]): ApprovalRef | null | undefined {
  if (raw === null) return null;
  if (isObj(raw) && nonEmpty(raw.approvalId) && nonEmpty(raw.approver) && nonEmpty(raw.at)
    && typeof raw.planRevision === 'number' && Number.isInteger(raw.planRevision)) {
    return { approvalId: raw.approvalId, approver: raw.approver, planRevision: raw.planRevision, at: raw.at };
  }
  errors.push('approval must be null or { approvalId, approver, planRevision, at }');
  return undefined;
}

/** Hand-written validation. Collects every problem instead of stopping at the first. Returns a normalized copy. */
export function validateMap(raw: unknown): Result<ProjectMap> {
  if (!isObj(raw)) return fail('map must be an object');
  const errors: string[] = [];

  if (!nonEmpty(raw.projectId)) errors.push('projectId must be a non-empty string');
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) {
    errors.push(`revision must be an integer >= 1, got ${String(raw.revision)}`);
  }
  if (!(FACTORY_JOBS as readonly unknown[]).includes(raw.job)) errors.push(`job must be one of ${FACTORY_JOBS.join(', ')}`);
  if (!(SIZE_ORDER as readonly unknown[]).includes(raw.size)) errors.push(`size must be one of ${SIZE_ORDER.join(', ')}`);
  if (!nonEmpty(raw.outcome)) errors.push('outcome must be a non-empty string');
  if (!strs(raw.constraints)) errors.push('constraints must be an array of strings');
  if (!strs(raw.trustBoundaries)) errors.push('trustBoundaries must be an array of strings');

  const slices: Slice[] = [];
  if (!Array.isArray(raw.slices)) errors.push('slices must be an array');
  else raw.slices.forEach((s, i) => { const p = parseSlice(s, i, errors); if (p) slices.push(p); });

  const acceptance: AcceptanceItem[] = [];
  if (!Array.isArray(raw.acceptance)) errors.push('acceptance must be an array');
  else raw.acceptance.forEach((a, i) => { const p = parseAcceptance(a, i, errors); if (p) acceptance.push(p); });

  const approval = parseApproval(raw.approval, errors);

  for (const id of dupes(slices.map((s) => s.id))) errors.push(`duplicate slice id: ${id}`);
  for (const id of dupes(acceptance.map((a) => a.id))) errors.push(`duplicate acceptance id: ${id}`);
  for (const a of acceptance) {
    if (a.checkIds.length === 0) errors.push(`acceptance ${a.id} has no check ids; every acceptance item needs a source-linked check`);
  }
  const knownSlices = new Set(slices.map((s) => s.id));
  const knownAcceptance = new Set(acceptance.map((a) => a.id));
  for (const s of slices) {
    if (s.allowedPaths.length === 0) errors.push(`slice ${s.id} has empty allowedPaths; a slice needs an explicit scope`);
    for (const dep of s.dependsOn) {
      if (!knownSlices.has(dep)) errors.push(`slice ${s.id} depends on unknown slice ${dep}`);
    }
    for (const a of s.acceptanceIds) {
      if (!knownAcceptance.has(a)) errors.push(`slice ${s.id} references undefined acceptance id ${a}`);
    }
  }
  for (const cycle of findCycles(slices)) errors.push(`dependency cycle: ${cycle.join(' -> ')}`);

  if (raw.size === 'product' && strs(raw.trustBoundaries)) {
    const declared = raw.trustBoundaries.length > 0 && raw.trustBoundaries.every((b) => b.trim() !== '');
    const naOnly = raw.trustBoundaries.length === 1 && NOT_APPLICABLE.test(raw.trustBoundaries[0]!);
    const naMixed = raw.trustBoundaries.some((b) => /^not_applicable\b/.test(b)) && !naOnly;
    if (!declared) errors.push('product size needs trustBoundaries, or an explicit ["not_applicable: <reason>"]');
    else if (naMixed) errors.push('trustBoundaries "not_applicable" must be the only entry and carry a reason: ["not_applicable: <reason>"]');
  }

  if (errors.length > 0) return fail(...errors);
  return ok({
    projectId: raw.projectId as string,
    revision: raw.revision as number,
    job: raw.job as ProjectMap['job'],
    size: raw.size as ProjectMap['size'],
    outcome: raw.outcome as string,
    constraints: [...(raw.constraints as string[])],
    trustBoundaries: [...(raw.trustBoundaries as string[])],
    acceptance,
    slices,
    approval: approval ?? null,
  });
}
