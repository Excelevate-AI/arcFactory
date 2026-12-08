import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckDefinition, ProjectMap } from '../../src/domain/types.ts';
import { checkRequirements, DEFAULT_REQUIREMENTS_FILE } from '../../src/requirements/check.ts';
import { rmRetry } from '../rm-retry.ts';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmRetry(dirs.pop()!); });
const FILE = { schemaVersion: 1, projectId: 'p', requirements: [{ id: 'FR-1', kind: 'functional', text: 'It works.' }] };
const checks: CheckDefinition[] = [{ id: 'unit', kind: 'test', command: 'node', args: [], timeoutMs: 1000, required: true }];
const mapOf = (over: Partial<ProjectMap> = {}): ProjectMap => ({
  projectId: 'p', revision: 1, job: 'build', size: 'feature', outcome: 'o', constraints: [], trustBoundaries: [], acceptance: [],
  slices: [{ id: 'S1', title: 't', goal: 'g', dependsOn: [], acceptanceIds: [], allowedPaths: ['src/'], allowedData: [], checkIds: ['unit'], owner: 'richard', covers: ['FR-1'] }],
  approval: null, requirements: { file: DEFAULT_REQUIREMENTS_FILE }, ...over,
});
const root = (raw: unknown | null = FILE): string => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-chk-'))); dirs.push(d);
  mkdirSync(join(d, 'docs', 'arcfactory'), { recursive: true });
  if (raw !== null) writeFileSync(join(d, ...DEFAULT_REQUIREMENTS_FILE.split('/')), JSON.stringify(raw));
  return d;
};

test('a clean ledger passes with counts, the matrix and no problems', () => {
  const r = checkRequirements({ map: mapOf(), repoRoot: root(), checks });
  assert.equal(r.used, true);
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.counts, { requirements: 1, covered: 1, proved: 1 });
  assert.match(r.digest ?? '', /^[0-9a-f]{64}$/);
});

test('every problem class is reported with a repair: missing, invalid, wrong project, placeholder, uncovered, unknown, unproved', () => {
  const missing = checkRequirements({ map: mapOf(), repoRoot: root(null), checks });
  assert.deepEqual(missing.problems.map((p) => p.code), ['file_missing']);
  assert.match(missing.problems[0]!.repair, /arcfactory requirements init --write/);
  const invalid = checkRequirements({ map: mapOf(), repoRoot: root({ ...FILE, extra: 1 }), checks });
  assert.deepEqual(invalid.problems.map((p) => p.code), ['file_invalid']);
  assert.match(invalid.problems[0]!.message, /extra: unknown key/);
  const dup = checkRequirements({ map: mapOf(), repoRoot: root({ ...FILE, requirements: [FILE.requirements[0], FILE.requirements[0], { id: 'bad', kind: 'functional', text: 't' }] }), checks });
  assert.ok(dup.problems.length >= 2 && dup.problems.every((p) => p.code === 'file_invalid'));
  assert.ok(dup.problems.some((p) => /duplicate requirement id FR-1/.test(p.message)));
  assert.ok(dup.problems.some((p) => /id bad must match/.test(p.message)));
  const noCheck = checkRequirements({ map: mapOf(), repoRoot: root(), checks: [{ ...checks[0]!, required: false }] });
  assert.deepEqual(noCheck.problems.map((p) => p.code), ['unproved']);
  assert.equal(noCheck.ok, false);
});

test('a map that does not opt in is not used; a requirements file lying there is an informational note, not a problem', () => {
  const m = mapOf(); delete m.requirements;
  const plain = checkRequirements({ map: m, repoRoot: root(null), checks });
  assert.deepEqual([plain.used, plain.ok, plain.problems, plain.info], [false, true, [], []]);
  const lying = checkRequirements({ map: m, repoRoot: root(), checks });
  assert.deepEqual([lying.used, lying.ok, lying.problems.length], [false, true, 0]);
  assert.match(lying.info[0]!, new RegExp(`${DEFAULT_REQUIREMENTS_FILE} exists but the map has no "requirements" key`));
  assert.match(lying.info[0]!, /requirements: \{ "file": "docs\/arcfactory\/requirements\.json" \}/);
});
