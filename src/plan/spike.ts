import type { ProjectMap } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { validateMap } from './validate.ts';

export interface SpikeRecord {
  id: string;
  /** Repo-relative paths holding the spike's disposable evidence. Preserved, never accepted as code. */
  evidencePaths: string[];
}

const BASE = /^base:\s*\S+/;

/** Comparable form of a repo-relative path or simple glob prefix. */
function norm(p: string): string {
  return p.trim().replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/\/\*{1,2}$/, '').replace(/\/+$/, '');
}

function overlaps(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * AF-010: a Spike never becomes accepted code by reuse. Promotion needs a fresh Feature or Product map with
 * acceptance items that have checks, a base revision (a `base: <rev>` constraint; the domain map has no base field)
 * and slice scopes that do not reuse the spike's evidence paths. The result is unapproved and carries
 * `promoted-from: <spike id>` in its constraints.
 */
export function promoteSpike(spike: SpikeRecord, newMap: ProjectMap): Result<ProjectMap> {
  const valid = validateMap(newMap);
  const errors: string[] = valid.ok ? [] : [...valid.errors];
  const m = valid.ok ? valid.value : newMap;

  if (m.size === 'spike') errors.push('promotion needs a feature or product brief, not size "spike"');
  if (!Array.isArray(m.acceptance) || m.acceptance.length === 0) {
    errors.push('promotion needs acceptance items with source-linked checks; the map has none');
  }
  if (!Array.isArray(m.constraints) || !m.constraints.some((c) => BASE.test(c))) {
    errors.push('promotion needs a base revision: add a constraint "base: <git revision>"');
  }
  for (const s of Array.isArray(m.slices) ? m.slices : []) {
    for (const path of s.allowedPaths ?? []) {
      const reused = spike.evidencePaths.find((e) => overlaps(path, e));
      if (reused !== undefined) {
        errors.push(`slice ${s.id} allowedPaths "${path}" reuses spike evidence "${reused}"; write accepted code in a fresh slice and path`);
      }
    }
  }
  if (errors.length > 0 || !valid.ok) return fail(...errors);

  const note = `promoted-from: ${spike.id}`;
  const constraints = m.constraints.includes(note) ? m.constraints : [...m.constraints, note];
  return ok({ ...m, constraints, approval: null });
}
