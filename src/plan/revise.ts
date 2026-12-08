import { digestOf } from '../domain/digest.ts';
import type { Iso, ProjectMap } from '../domain/types.ts';

export interface RevisionImpact {
  affectedSliceIds: string[];
  affectedAcceptanceIds: string[];
  changedFields: string[];
  /** True when an existing approval was voided by this revision. */
  invalidatesApproval: boolean;
  at: Iso;
}

const MATERIAL_FIELDS = ['job', 'size', 'outcome', 'constraints', 'trustBoundaries', 'acceptance', 'slices', 'requirements'] as const;

function byId<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((i) => [i.id, i] as const));
}

/** Ids present in either list whose item was added, removed or changed. */
function changedIds<T extends { id: string }>(prev: readonly T[], next: readonly T[]): Set<string> {
  const p = byId(prev);
  const n = byId(next);
  const out = new Set<string>();
  for (const [id, item] of n) if (!p.has(id) || digestOf(p.get(id)) !== digestOf(item)) out.add(id);
  for (const id of p.keys()) if (!n.has(id)) out.add(id);
  return out;
}

/**
 * AF-008. Produces the next revision of a map and the impact of the change.
 * A material change (job, size, outcome, constraints, trustBoundaries, acceptance, slices) increments the
 * revision and clears approval. The result never takes projectId, revision or approval from `next`.
 */
export function reviseMap(prev: ProjectMap, next: ProjectMap, opts: { at: Iso }): { map: ProjectMap; impact: RevisionImpact } {
  const changedFields = MATERIAL_FIELDS.filter((f) => digestOf(prev[f] ?? null) !== digestOf(next[f] ?? null)) as string[];
  if (changedFields.length === 0) {
    return {
      map: { ...next, projectId: prev.projectId, revision: prev.revision, approval: prev.approval },
      impact: { affectedSliceIds: [], affectedAcceptanceIds: [], changedFields: [], invalidatesApproval: false, at: opts.at },
    };
  }

  const changedAcceptance = changedIds(prev.acceptance, next.acceptance);
  const direct = changedIds(prev.slices, next.slices);
  const prevSlices = byId(prev.slices);
  const nextSlices = byId(next.slices);
  for (const s of [...prev.slices, ...next.slices]) {
    if (s.acceptanceIds.some((a) => changedAcceptance.has(a))) direct.add(s.id);
  }

  // Close over dependents, using both the old and the new graph so removed slices still propagate.
  const affected = new Set(direct);
  for (let grew = true; grew;) {
    grew = false;
    for (const s of [...prev.slices, ...next.slices]) {
      if (!affected.has(s.id) && s.dependsOn.some((d) => affected.has(d))) { affected.add(s.id); grew = true; }
    }
  }

  const affectedSliceIds = [
    ...next.slices.filter((s) => affected.has(s.id)).map((s) => s.id),
    ...prev.slices.filter((s) => affected.has(s.id) && !nextSlices.has(s.id)).map((s) => s.id),
  ];
  const touchedAcceptance = new Set(changedAcceptance);
  for (const id of affectedSliceIds) {
    for (const a of (nextSlices.get(id) ?? prevSlices.get(id))!.acceptanceIds) touchedAcceptance.add(a);
  }
  const nextAcceptanceIds = next.acceptance.map((a) => a.id);
  const affectedAcceptanceIds = [
    ...nextAcceptanceIds.filter((id) => touchedAcceptance.has(id)),
    ...prev.acceptance.map((a) => a.id).filter((id) => touchedAcceptance.has(id) && !nextAcceptanceIds.includes(id)),
  ];

  return {
    map: { ...next, projectId: prev.projectId, revision: prev.revision + 1, approval: null },
    impact: { affectedSliceIds, affectedAcceptanceIds, changedFields, invalidatesApproval: prev.approval !== null, at: opts.at },
  };
}
