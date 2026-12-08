import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRunStore } from '../../src/store/index.ts';
import type { RunEvent } from '../../src/domain/types.ts';
import { UNIT_SCRIPT } from '../controller/harness.ts';
import { mapObject, recipeJson, stateDirFor, withRun } from '../cli/helpers.ts';
import type { Harness, HarnessOptions } from '../cli/helpers.ts';

export const REQ_FILE = 'docs/arcfactory/requirements.json';
export const reqFile = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1, projectId: 'proj-cli',
  requirements: [
    { id: 'FR-1', kind: 'functional', text: 'The marker file exists and says done.' },
    { id: 'AC-1', kind: 'acceptance', text: 'A reviewer can read done.txt and see the word done.' },
  ],
  ...over,
});
export const UNIT = { id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true };

/** A project that opts in to the ledger: recipe with one required check, a map whose slice S1 covers FR-1 and AC-1, and a valid requirements file. */
export function reqProject(o: Pick<HarnessOptions, 'key' | 'boundary'> & { mapOver?: Record<string, unknown>; slice?: Record<string, unknown>; file?: Record<string, unknown> | string | null; recipe?: Record<string, unknown> } = {}): Harness {
  const h = withRun({ ...(o.key !== undefined ? { key: o.key } : {}), ...(o.boundary !== undefined ? { boundary: o.boundary } : {}) });
  h.write('.arcfactory/project.json', recipeJson({ checks: [UNIT], ...(o.recipe ?? {}) }));
  const base = mapObject() as { slices: Array<Record<string, unknown>> };
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({
    requirements: { file: REQ_FILE }, slices: [{ ...base.slices[0], covers: ['FR-1', 'AC-1'], ...(o.slice ?? {}) }], ...(o.mapOver ?? {}),
  }), null, 2)}\n`);
  if (o.file !== null) h.write(REQ_FILE, typeof o.file === 'string' ? o.file : `${JSON.stringify(o.file ?? reqFile(), null, 2)}\n`);
  return h;
}

export const readText = (h: Harness, rel: string): string => readFileSync(join(h.repo.root, ...rel.split('/')), 'utf8');
export const editFile = (h: Harness, rel: string, fn: (s: string) => string): void => writeFileSync(join(h.repo.root, ...rel.split('/')), fn(readText(h, rel)));
export const exists = (h: Harness, rel: string): boolean => existsSync(join(h.repo.root, ...rel.split('/')));
export function events(h: Harness): RunEvent[] {
  const s = openRunStore(stateDirFor(h), h.clock);
  if (!s.ok) throw new Error(s.errors.join('; '));
  const r = s.value.read();
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.value;
}
export const countOf = (h: Harness, type: string): number => events(h).filter((e) => e.type === type).length;

// ---- controller-level helpers (no CLI): evidence built the way the CLI would, for tests that are not about reading files ----------
import { requirementsDigest } from '../../src/requirements/schema.ts';
import type { RequirementsFile } from '../../src/requirements/schema.ts';
import type { RequirementsEvidence } from '../../src/requirements/evidence.ts';
import type { ProjectMap } from '../../src/domain/types.ts';
import { baseMap, baseSlice } from '../controller/harness.ts';

export const CTL_FILE: RequirementsFile = { schemaVersion: 1, projectId: 'proj-ctl', requirements: [{ id: 'FR-1', kind: 'functional', text: 'The feature marker file says done.' }] };

/** The controller test map, opted in, with S1 covering FR-1 (its required check `unit` comes from basePolicy). */
export const optedInMap = (over: Partial<ProjectMap> = {}): ProjectMap => baseMap({ requirements: { file: REQ_FILE }, slices: [baseSlice({ covers: ['FR-1'] })], ...over });

export const approvedEvidence = (content: RequirementsFile = CTL_FILE, over: { seq?: number; approver?: string } = {}): Extract<RequirementsEvidence, { state: 'approved' }> => ({
  state: 'approved', path: REQ_FILE, digest: requirementsDigest(content), content, counts: { requirements: content.requirements.length, covered: content.requirements.length, proved: content.requirements.length },
  approval: { approver: over.approver ?? 'richard', approvalId: 'rq-1', at: '2026-12-06T09:00:00.000Z', seq: over.seq ?? 4 },
});
