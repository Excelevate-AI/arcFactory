import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckDefinition, ProjectMap } from '../domain/types.ts';
import { analyseCoverage } from './coverage.ts';
import type { Coverage, JudgeLabels, RequirementsProblem } from './coverage.ts';
import { readRequirementsFile } from './read.ts';
import type { RequirementsFile } from './schema.ts';

export const DEFAULT_REQUIREMENTS_FILE = 'docs/arcfactory/requirements.json';

export interface CheckReport {
  /** The map opts in to the ledger. */
  used: boolean;
  path: string | null;
  /** No problems. Notes in `info` never fail a check. */
  ok: boolean;
  problems: RequirementsProblem[];
  info: string[];
  content?: RequirementsFile;
  digest?: string;
  counts?: Coverage['counts'];
  coverage?: Pick<Coverage, 'byRequirement' | 'bySlice'>;
}

/**
 * The one check behind `arcfactory requirements check`, `plan validate` and the doctor item: read the file the map names, validate it, build the
 * coverage matrix, list every problem with its repair. Read-only. A map that does not opt in is simply "not used".
 */
export function checkRequirements(i: { map: ProjectMap; repoRoot: string; checks: readonly CheckDefinition[]; judgeLabels?: JudgeLabels }): CheckReport {
  if (i.map.requirements === undefined) {
    let lying = false;
    try { lying = lstatSync(join(i.repoRoot, ...DEFAULT_REQUIREMENTS_FILE.split('/'))).isFile(); } catch { /* absent */ }
    return {
      used: false, path: null, ok: true, problems: [],
      info: lying ? [`${DEFAULT_REQUIREMENTS_FILE} exists but the map has no "requirements" key, so the ledger is not in use. To use it, add requirements: { "file": "${DEFAULT_REQUIREMENTS_FILE}" } and a covers list on each slice to docs/arcfactory/map.json (a plan revision), or ignore the file.`] : [],
    };
  }
  const path = i.map.requirements.file;
  const read = readRequirementsFile(i.repoRoot, path);
  if (!read.ok) {
    const problems: RequirementsProblem[] = read.kind === 'missing'
      ? [{ code: 'file_missing', message: `${path} does not exist, but the map opts in to the requirements ledger`, repair: `run "arcfactory requirements init --write" to create a skeleton at ${DEFAULT_REQUIREMENTS_FILE} (or point requirements.file at your file), edit it, then run "arcfactory requirements check".` }]
      : read.kind === 'unreadable'
        ? [{ code: 'file_unreadable', message: read.reason, repair: `fix ${path} (a regular file inside the repository, under 256 KiB), then run "arcfactory requirements check".` }]
        : read.errors.map((e) => ({ code: 'file_invalid' as const, message: `${path}: ${e}`, repair: `edit ${path} to fix this, then run "arcfactory requirements check".` }));
    return { used: true, path, ok: false, problems, info: [] };
  }
  const cov = analyseCoverage(i.map, read.file, i.checks, i.judgeLabels);
  return {
    used: true, path, ok: cov.problems.length === 0, problems: cov.problems, info: [], content: read.file, digest: read.digest, counts: cov.counts,
    coverage: { byRequirement: cov.byRequirement, bySlice: cov.bySlice },
  };
}
