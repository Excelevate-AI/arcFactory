import type { CheckDefinition, ProjectMap } from '../domain/types.ts';
import { relevantCheckIds } from '../plan/checks.ts';
import type { RequirementsFile } from './schema.ts';
import { shown } from './schema.ts';

/** The text `requirements init` writes into its two placeholders. A requirement that still contains it can never be approved. */
export const PLACEHOLDER_MARK = '[REPLACE THIS]';

export type ProblemCode = 'file_missing' | 'file_unreadable' | 'file_invalid' | 'wrong_project' | 'placeholder' | 'uncovered' | 'unknown' | 'unproved';
export interface RequirementsProblem { code: ProblemCode; message: string; repair: string; id?: string; slice?: string }

export interface Coverage {
  /** In file order (by id): the slices that cover each requirement, and whether at least one of them has a required check. */
  byRequirement: { id: string; slices: string[]; proved: boolean; judgedBy?: string[] }[];
  /** In map order: the ids each slice declares (as written, including unknown ones). */
  bySlice: { slice: string; covers: string[] }[];
  counts: { requirements: number; covered: number; proved: number };
  problems: RequirementsProblem[];
}

/**
 * For each judge check id, the requirement ids that check's APPROVED hidden suite is labelled with (absent for a check whose suite is not approved).
 * Display only: it adds `judgedBy` to a row and changes nothing about `proved`.
 */
export type JudgeLabels = Record<string, readonly string[]>;

const sorted = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The one analysis every surface uses (`requirements check`, `plan validate`, the controller, status, the floor, doctor).
 * Pure: it reads nothing. `checks` is the recipe's check list, so "has a required check" means a check the controller will really run.
 *
 * What it establishes: every requirement is declared by at least one slice and at least one such slice has a required check.
 * What it does not: that the check observes the requirement. That is the owner's claim, approved with the text.
 */
export function analyseCoverage(map: ProjectMap, file: RequirementsFile, checks: readonly CheckDefinition[], judgeLabels?: JudgeLabels): Coverage {
  if (map.requirements === undefined) throw new Error('analyseCoverage needs a map that opted in to the requirements ledger');
  const path = map.requirements.file;
  const problems: RequirementsProblem[] = [];
  if (file.projectId !== map.projectId) {
    problems.push({
      code: 'wrong_project', message: `${path} names project ${shown(file.projectId)}, but this map is for project ${shown(map.projectId)}`,
      repair: `set "projectId" in ${path} to ${shown(map.projectId)} (or point requirements.file at the right file), then run "arcfactory requirements check".`,
    });
  }
  const known = new Set(file.requirements.map((r) => r.id));
  const required = new Set(checks.filter((c) => c.required).map((c) => c.id));
  const proving = (sliceId: string): boolean => {
    const s = map.slices.find((x) => x.id === sliceId)!;
    return relevantCheckIds(s, map.acceptance).some((id) => required.has(id));
  };
  const coveredBy = new Map<string, string[]>();
  for (const s of map.slices) for (const id of s.covers ?? []) if (known.has(id)) coveredBy.set(id, [...(coveredBy.get(id) ?? []), s.id]);

  const byRequirement = sorted(known).map((id) => {
    const slices = coveredBy.get(id) ?? [];
    const row: Coverage['byRequirement'][number] = { id, slices, proved: slices.some(proving) };
    if (judgeLabels !== undefined) {
      // Which required judge checks, relevant to a slice that covers this requirement, carry an approved suite labelled with it.
      const judgedBy = new Set<string>();
      for (const sid of slices) {
        const s = map.slices.find((x) => x.id === sid)!;
        for (const cid of relevantCheckIds(s, map.acceptance)) if (required.has(cid) && judgeLabels[cid]?.includes(id)) judgedBy.add(cid);
      }
      row.judgedBy = sorted(judgedBy);
    }
    return row;
  });
  for (const r of file.requirements) if (r.text.includes(PLACEHOLDER_MARK)) {
    problems.push({
      code: 'placeholder', id: r.id, message: `${r.id} is still the placeholder text from "arcfactory requirements init"`,
      repair: `edit ${r.id} in ${path}: replace the whole text with one observable statement, or delete the requirement; then run "arcfactory requirements check".`,
    });
  }
  for (const row of byRequirement) {
    if (row.slices.length === 0) {
      problems.push({
        code: 'uncovered', id: row.id, message: `${row.id} is covered by no slice, so nothing in the plan delivers it`,
        repair: `add "${row.id}" to the covers list of the slice that delivers it in docs/arcfactory/map.json (a plan revision: it needs "arcfactory plan approve" again), or delete ${row.id} from ${path}.`,
      });
    } else if (!row.proved) {
      const names = row.slices.join(', ');
      const one = row.slices.length === 1;
      problems.push({
        code: 'unproved', id: row.id, slice: row.slices[0]!,
        message: `${row.id} is covered only by ${one ? 'slice' : 'slices'} ${names}, ${one ? 'which has' : 'which have'} no required check, so nothing would observe it`,
        repair: `give ${row.slices[0]!} a required check (checkIds, or an acceptance item with one) or cover ${row.id} from a slice that has one; a check must exist in .arcfactory/project.json with "required": true.`,
      });
    }
  }
  for (const s of map.slices) for (const id of s.covers ?? []) {
    if (!known.has(id)) {
      problems.push({
        code: 'unknown', slice: s.id, id: shown(id), message: `slice ${s.id} covers ${shown(id)}, which is not in ${path}`,
        repair: `remove ${shown(id)} from ${s.id}'s covers or add it to the requirements file; then run "arcfactory requirements check".`,
      });
    }
  }
  const covered = byRequirement.filter((r) => r.slices.length > 0).length;
  return {
    byRequirement, bySlice: map.slices.map((s) => ({ slice: s.id, covers: [...(s.covers ?? [])] })),
    counts: { requirements: known.size, covered, proved: byRequirement.filter((r) => r.proved).length }, problems,
  };
}

