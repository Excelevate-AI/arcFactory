import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CheckDefinition, ProjectMap } from '../../src/domain/types.ts';
import { PLACEHOLDER_MARK, analyseCoverage } from '../../src/requirements/coverage.ts';
import type { RequirementsFile } from '../../src/requirements/schema.ts';

const check = (id: string, required = true): CheckDefinition => ({ id, kind: 'test', command: 'node', args: [], timeoutMs: 1000, required });
const slice = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `T${id}`, goal: 'g', dependsOn: [], acceptanceIds: [], allowedPaths: ['src/'], allowedData: [], checkIds: ['unit'], owner: 'richard', ...over,
});
const mapOf = (slices: ReturnType<typeof slice>[], over: Partial<ProjectMap> = {}): ProjectMap => ({
  projectId: 'p', revision: 1, job: 'build', size: 'feature', outcome: 'o', constraints: [], trustBoundaries: [],
  acceptance: [{ id: 'AC-1', text: 'x', checkIds: ['lint'] }], slices, approval: null, requirements: { file: 'docs/arcfactory/requirements.json' }, ...over,
});
const fileOf = (...ids: string[]): RequirementsFile => ({ schemaVersion: 1, projectId: 'p', requirements: ids.map((id) => ({ id, kind: 'functional' as const, text: `${id} holds.` })) });
const codes = (r: ReturnType<typeof analyseCoverage>): string[] => r.problems.map((p) => p.code);

test('a fully covered and proved file has a matrix both ways and no problems', () => {
  const r = analyseCoverage(mapOf([slice('S1', { covers: ['FR-1', 'FR-2'] }), slice('S2', { covers: ['FR-2'] })]), fileOf('FR-1', 'FR-2'), [check('unit')]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.byRequirement, [{ id: 'FR-1', slices: ['S1'], proved: true }, { id: 'FR-2', slices: ['S1', 'S2'], proved: true }]);
  assert.deepEqual(r.bySlice, [{ slice: 'S1', covers: ['FR-1', 'FR-2'] }, { slice: 'S2', covers: ['FR-2'] }]);
  assert.deepEqual(r.counts, { requirements: 2, covered: 2, proved: 2 });
});

test('a requirement covered by no slice is uncovered, with the exact repair', () => {
  const r = analyseCoverage(mapOf([slice('S1', { covers: ['FR-1'] })]), fileOf('FR-1', 'FR-2'), [check('unit')]);
  assert.deepEqual(codes(r), ['uncovered']);
  assert.equal(r.problems[0]!.id, 'FR-2');
  assert.match(r.problems[0]!.message, /FR-2 is covered by no slice/);
  assert.match(r.problems[0]!.repair, /add "FR-2" to the covers list of the slice that delivers it in docs\/arcfactory\/map\.json/);
  assert.deepEqual(r.counts, { requirements: 2, covered: 1, proved: 1 });
});

test('a slice covering an id that is not in the file is unknown', () => {
  const r = analyseCoverage(mapOf([slice('S1', { covers: ['FR-1', 'FR-9'] })]), fileOf('FR-1'), [check('unit')]);
  assert.deepEqual(codes(r), ['unknown']);
  assert.equal(r.problems[0]!.slice, 'S1');
  assert.match(r.problems[0]!.message, /slice S1 covers FR-9, which is not in docs\/arcfactory\/requirements\.json/);
  assert.match(r.problems[0]!.repair, /remove FR-9 from S1's covers or add it to the requirements file/);
});

test('covered only by slices with no required check is unproved, naming the slice and the repair', () => {
  const m = mapOf([slice('S1', { covers: ['FR-1'], checkIds: ['optional'] }), slice('S2', { covers: ['FR-2'], checkIds: ['unit'] })]);
  const r = analyseCoverage(m, fileOf('FR-1', 'FR-2'), [check('unit'), check('optional', false)]);
  assert.deepEqual(codes(r), ['unproved']);
  assert.match(r.problems[0]!.message, /FR-1 is covered only by slice S1, which has no required check/);
  assert.match(r.problems[0]!.repair, /give S1 a required check \(checkIds, or an acceptance item with one\) or cover FR-1 from a slice that has one/);
  assert.deepEqual(r.counts, { requirements: 2, covered: 2, proved: 1 });
});

test('one proved slice is enough; a check id that the recipe does not define does not prove anything; acceptance checks count', () => {
  const m = mapOf([slice('S1', { covers: ['FR-1'], checkIds: ['optional'] }), slice('S2', { covers: ['FR-1'], checkIds: ['ghost'] }), slice('S3', { covers: ['FR-2'], checkIds: [], acceptanceIds: ['AC-1'] })]);
  const r = analyseCoverage(m, fileOf('FR-1', 'FR-2'), [check('optional', false), check('lint')]);
  assert.deepEqual(codes(r), ['unproved']);
  assert.equal(r.problems[0]!.id, 'FR-1');
  assert.match(r.problems[0]!.message, /slices S1, S2, which have no required check/);
  assert.equal(r.byRequirement.find((x) => x.id === 'FR-2')!.proved, true);
});

test('a placeholder requirement is a problem even when it is covered and proved, so a skeleton can never pass', () => {
  const f = fileOf('FR-1', 'AC-1');
  f.requirements[0]!.text = `${PLACEHOLDER_MARK} Replace this with one observable statement.`;
  const r = analyseCoverage(mapOf([slice('S1', { covers: ['FR-1', 'AC-1'] })]), f, [check('unit')]);
  assert.deepEqual(codes(r), ['placeholder']);
  assert.match(r.problems[0]!.message, /FR-1 is still the placeholder text/);
  assert.match(r.problems[0]!.repair, /edit FR-1 in docs\/arcfactory\/requirements\.json/);
});

test('a file for another project is a problem', () => {
  const f = fileOf('FR-1'); f.projectId = 'other';
  const r = analyseCoverage(mapOf([slice('S1', { covers: ['FR-1'] })]), f, [check('unit')]);
  assert.deepEqual(codes(r), ['wrong_project']);
  assert.match(r.problems[0]!.message, /names project other, but this map is for project p/);
});

test('problems are ordered deterministically and the hostile id in covers is printed safely', () => {
  const m = mapOf([slice('S1', { covers: ['FR-1\u001b[2J'] })]);
  const r = analyseCoverage(m, fileOf('FR-1'), [check('unit')]);
  assert.deepEqual(codes(r), ['uncovered', 'unknown']);
  assert.doesNotMatch(JSON.stringify(r.problems), /\\u001b/, 'JSON.stringify would show a raw ESC as \\u001b');
  assert.match(r.problems[1]!.message, /\\x1b/);
});

test('a map that does not opt in has no coverage to analyse', () => {
  const m = mapOf([slice('S1')]); delete m.requirements;
  assert.throws(() => analyseCoverage(m, fileOf('FR-1'), [check('unit')]), /opted in/);
});
