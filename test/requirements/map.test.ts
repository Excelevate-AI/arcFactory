import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapContentDigest, reviseMap, validateMap } from '../../src/plan/index.ts';

const slice = (over: Record<string, unknown> = {}) => ({
  id: 'S1', title: 'Feature file', goal: 'Create the feature marker file', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/'], allowedData: [], checkIds: ['unit'], owner: 'richard', ...over,
});
export const rawMap = (over: Record<string, unknown> = {}) => ({
  projectId: 'proj-pin', revision: 4, job: 'build', size: 'feature', outcome: 'The feature marker file exists and says done.', constraints: ['no network'], trustBoundaries: [],
  acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: ['unit'] }], slices: [slice()], approval: null, ...over,
});
const must = (raw: unknown) => { const r = validateMap(raw); assert.ok(r.ok, r.ok ? '' : r.errors.join('; ')); return r.value; };
const errs = (raw: unknown): string => { const r = validateMap(raw); assert.equal(r.ok, false); return r.ok ? '' : r.errors.join('\n'); };

// Pinned from the code as it was BEFORE the requirements ledger existed: an existing map must keep digesting to exactly this, or every
// existing plan approval in the field would silently go stale.
const PINNED_DIGEST = '51b949782742301a1b0ff8fa808cc1abcddf12bb2023909c2e3285063477f7c2';

test('a map without the opt-in validates and digests byte-for-byte as it did before the ledger existed', () => {
  const m = must(rawMap());
  assert.equal(mapContentDigest(m), PINNED_DIGEST);
  assert.equal('requirements' in m, false);
  assert.equal('covers' in m.slices[0]!, false);
  assert.deepEqual(Object.keys(m).sort(), ['acceptance', 'approval', 'constraints', 'job', 'outcome', 'projectId', 'revision', 'size', 'slices', 'trustBoundaries']);
});

test('the opt-in is { file } inside the repo; covers is a list of requirement ids on a slice; both are preserved and digested', () => {
  const m = must(rawMap({ requirements: { file: 'docs/arcfactory/requirements.json' }, slices: [slice({ covers: ['FR-1', 'AC-2'] })] }));
  assert.deepEqual(m.requirements, { file: 'docs/arcfactory/requirements.json' });
  assert.deepEqual(m.slices[0]!.covers, ['FR-1', 'AC-2']);
  assert.notEqual(mapContentDigest(m), PINNED_DIGEST);
});

test('removing or changing the opt-in or a covers list changes the plan digest (so the plan approval goes stale)', () => {
  const on = must(rawMap({ requirements: { file: 'docs/arcfactory/requirements.json' }, slices: [slice({ covers: ['FR-1'] })] }));
  const off = must(rawMap({ slices: [slice()] }));
  const other = must(rawMap({ requirements: { file: 'docs/other.json' }, slices: [slice({ covers: ['FR-1'] })] }));
  const moreCover = must(rawMap({ requirements: { file: 'docs/arcfactory/requirements.json' }, slices: [slice({ covers: ['FR-1', 'FR-2'] })] }));
  const digests = new Set([on, off, other, moreCover].map(mapContentDigest));
  assert.equal(digests.size, 4);
});

test('requirements.file rules: required string, repo-relative, forward slashes, no dot segments, .json, no control characters, no unknown keys', () => {
  for (const file of ['', '/etc/x.json', 'C:/x.json', 'c:\\x.json', '\\\\host\\share\\x.json', '../x.json', 'docs/../../x.json', 'docs//x.json', './x.json', 'docs\\x.json', 'docs/x.txt', 'docs/x.json\n', 'docs/\u202ex.json', 'docs/', 5, null]) {
    assert.match(errs(rawMap({ requirements: { file } })), /requirements\.file/, JSON.stringify(file));
  }
  assert.match(errs(rawMap({ requirements: {} })), /requirements\.file must be/);
  assert.match(errs(rawMap({ requirements: { file: 'a.json', extra: 1 } })), /requirements\.extra: unknown key/);
  assert.match(errs(rawMap({ requirements: 'docs/r.json' })), /requirements must be an object/);
  assert.match(errs(rawMap({ requirements: { file: 'docs/arcfactory/map.json' } })), /requirements\.file must not be the project map itself/);
  assert.ok(validateMap(rawMap({ requirements: { file: 'r.json' } })).ok);
});

test('covers rules: array of well-formed ids, no duplicates, only with the opt-in', () => {
  const on = (covers: unknown) => rawMap({ requirements: { file: 'r.json' }, slices: [slice({ covers })] });
  assert.match(errs(on('FR-1')), /slice S1: covers must be an array of requirement ids/);
  assert.match(errs(on([1])), /slice S1: covers must be an array of requirement ids/);
  assert.match(errs(on(['fr-1'])), /slice S1: covers entry .* must match/);
  assert.match(errs(on(['FR-1', 'FR-1'])), /slice S1: covers lists FR-1 twice/);
  assert.ok(validateMap(on([])).ok, 'a slice may cover nothing');
  assert.match(errs(rawMap({ slices: [slice({ covers: ['FR-1'] })] })), /slice S1 declares covers but the map has no "requirements" key/);
  assert.match(errs(on(Array.from({ length: 501 }, (_, i) => `FR-${i + 1}`))), /covers lists more than 500/);
  assert.match(errs(on(['FR-1\u001b[2J'])), /\\x1b/);
});

test('revising a map that adds, removes or changes the opt-in or covers is a material change and voids the approval', () => {
  const prev = must(rawMap());
  const next = must(rawMap({ requirements: { file: 'r.json' }, slices: [slice({ covers: ['FR-1'] })] }));
  const { impact, map } = reviseMap({ ...prev, approval: { approvalId: 'a', approver: 'richard', planRevision: 4, at: 'x' } }, next, { at: 'now' });
  assert.deepEqual(impact.changedFields.sort(), ['requirements', 'slices']);
  assert.equal(impact.invalidatesApproval, true);
  assert.equal(map.revision, 5);
  assert.deepEqual(map.requirements, { file: 'r.json' });
  assert.equal(reviseMap(prev, prev, { at: 'now' }).impact.changedFields.length, 0);
});
