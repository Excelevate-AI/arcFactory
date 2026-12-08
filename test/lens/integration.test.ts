// The lens inside the slice pack (the optional `neighbourhood` section) and inside `survey` (the blast-radius hint).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotTree } from '../../src/boundary/fixture.ts';
import { runSlice } from '../../src/controller/index.ts';
import { buildIndex } from '../../src/lens/build.ts';
import { sliceNeighbourhood } from '../../src/lens/pack.ts';
import { writeIndexFile } from '../../src/lens/persist.ts';
import { checkerPasses, GOOD_FILES, briefOf, makeProject, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { makeHarness, mapObject, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';

const CODE: Record<string, string> = {
  'src/feature/core.ts': "import { shared } from '../shared/s.ts';\nexport function core() { return shared(); }\n",
  'src/shared/s.ts': 'export function shared() { return 1; }\n',
  'src/consumer1.ts': "import { core } from './feature/core.ts';\ncore();\n",
  'src/consumer2.ts': "import { core } from './feature/core.ts';\n",
};

function project(h: Harness): void {
  h.write('.arcfactory/project.json', recipeJson({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }] }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
}

const sectionsOf = (out: string): string[] => [...out.matchAll(/^ {2}(binding|optional) +(\w+) /gm)].map((m) => `${m[1]}:${m[2]}`);

// ---- pack: no index ---------------------------------------------------------------------------------------------------------------

test('without a saved index the pack is what it was before the lens: no neighbourhood section anywhere; the section request says "lens not built"', async () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    project(h);
    const r = await h.run('pack', 'S1');
    assert.equal(r.code, 0, r.err);
    assert.ok(!sectionsOf(r.out).includes('optional:neighbourhood'));
    assert.ok(!r.out.includes('neighbourhood'), 'the word does not appear at all');
    assert.ok(!r.out.includes('lens'));
    const sec = await h.run('pack', 'S1', '--section', 'neighbourhood');
    assert.equal(sec.code, 0);
    assert.match(sec.out, /^neighbourhood: not in this pack: lens not built \(run "arcfactory lens build" to index the code; the pack is complete without it\)\n$/);
    const bogus = await h.run('pack', 'S1', '--section', 'bogus');
    assert.equal(bogus.code, 1, 'an unknown section is still an error');
  } finally { h.cleanup(); }
});

test('building the index never changes a pack except by adding the optional section: the rest of the text is byte-identical', async () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    project(h);
    const before = (await h.run('pack', 'S1', '--json')).out;
    assert.equal((await h.run('lens', 'build')).code, 0);
    const after = (await h.run('pack', 'S1', '--json')).out;
    const a = JSON.parse(before);
    const b = JSON.parse(after);
    assert.notEqual(a.digest, b.digest);
    const stripped = (b.text as string).replace(/\n## \[optional\] neighbourhood\n[\s\S]*?(?=\n## \[|$)/, '');
    assert.notEqual(stripped, b.text, 'the section was present');
    // the header lists omitted ids; none changes, so removing the section restores the old text
    assert.equal(stripped.replace(/\n+$/, ''), (a.text as string).replace(/\n+$/, ''));
    assert.deepEqual(b.sections.map((s: any) => s.id).filter((id: string) => id !== 'neighbourhood'), a.sections.map((s: any) => s.id));
  } finally { h.cleanup(); }
});

// ---- pack: with an index -------------------------------------------------------------------------------------------------------------

test('with a saved index the pack gets a ranked, capped, advisory neighbourhood: outside imports and importers of the scope files, with expand commands', async () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    project(h);
    await h.run('lens', 'build');
    const r = await h.run('pack', 'S1');
    assert.equal(r.code, 0, r.err);
    const secs = sectionsOf(r.out);
    assert.ok(secs.includes('optional:neighbourhood'), secs.join(' '));
    assert.ok(secs.indexOf('optional:neighbourhood') > secs.indexOf('optional:files') && secs.indexOf('optional:neighbourhood') < secs.indexOf('optional:neighbours'), 'ranked after files, before neighbours');
    assert.match(r.out, /## \[optional\] neighbourhood/);
    assert.match(r.out, /advisory: this is a static view of nearby code, not a statement of what is true/);
    assert.match(r.out, /lens index [0-9a-f]{12} \(static scan, advisory\)/);
    assert.match(r.out, /src\/feature\/core\.ts/);
    assert.match(r.out, /imports \(outside the scope\): src\/shared\/s\.ts/);
    assert.match(r.out, /imported by \(outside the scope\): src\/consumer1\.ts, src\/consumer2\.ts/);
    assert.match(r.out, /expand: arcfactory lens users src\/feature\/core\.ts \| arcfactory lens blast src\/feature\/core\.ts/);
    const j = JSON.parse((await h.run('pack', 'S1', '--json')).out);
    const sec = j.sections.find((s: any) => s.id === 'neighbourhood');
    assert.equal(sec.class, 'optional');
    assert.equal(sec.included, true);
    const full = await h.run('pack', 'S1', '--section', 'neighbourhood');
    assert.match(full.out, /imported by \(outside the scope\)/);
  } finally { h.cleanup(); }
});

test('the neighbourhood is deterministic, never required, and is the first thing dropped from a short budget', async () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    project(h);
    await h.run('lens', 'build');
    const a = JSON.parse((await h.run('pack', 'S1', '--json')).out);
    const b = JSON.parse((await h.run('pack', 'S1', '--json')).out);
    assert.equal(a.digest, b.digest);
    const small = await h.run('pack', 'S1', '--bytes', '2048');
    assert.equal(small.code === 0 || small.code === 2, true);
    if (small.code === 0) {
      const j = JSON.parse((await h.run('pack', 'S1', '--bytes', '2048', '--json')).out);
      const n = j.sections.find((s: any) => s.id === 'neighbourhood');
      assert.equal(n.included, false, 'omitted, not squeezed in');
      assert.ok(j.omitted.some((o: any) => o.id === 'neighbourhood'));
      assert.ok(j.sections.filter((s: any) => s.class === 'binding').every((s: any) => s.included));
    }
  } finally { h.cleanup(); }
});

test('the neighbourhood follows the files: an edit after the build shows up in the next pack (the saved index is brought up to date in memory) and nothing is written', async () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    project(h);
    await h.run('lens', 'build');
    const state = snapshotTree(h.stateRoot).digest;
    h.write('src/consumer3.ts', "import { core } from './feature/core.ts';\n");
    const r = await h.run('pack', 'S1');
    assert.match(r.out, /imported by \(outside the scope\): src\/consumer1\.ts, src\/consumer2\.ts, src\/consumer3\.ts/);
    assert.equal(snapshotTree(h.stateRoot).digest, state);
  } finally { h.cleanup(); }
});

test('a damaged saved index or a scope with no indexed file leaves the pack as it was and says why when asked', async () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    project(h);
    await h.run('lens', 'build');
    const loc = join(stateDirFor(h, 'proj-cli'), 'lens', 'index.json');
    const { index } = buildIndex(h.repo.root);
    writeIndexFile(loc, index);
    writeFileSync(loc, 'garbage');
    const r = await h.run('pack', 'S1');
    assert.equal(r.code, 0);
    assert.ok(!r.out.includes('neighbourhood'));
    assert.match((await h.run('pack', 'S1', '--section', 'neighbourhood')).out, /the saved lens index cannot be used \(it is not valid JSON\)/);
    writeIndexFile(loc, index);
    h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({ slices: [{ ...(mapObject()['slices'] as any[])[0], allowedPaths: ['docs/'] }] }), null, 2)}\n`);
    assert.match((await h.run('pack', 'S1', '--section', 'neighbourhood')).out, /no indexed file lies inside the declared scope/);
  } finally { h.cleanup(); }
});

test('sliceNeighbourhood: not_built for no file, a path that does not exist, and never throws', () => {
  const h = makeHarness({ key: false, files: CODE });
  try {
    assert.deepEqual(sliceNeighbourhood(h.repo.root, null, ['src/']), { state: 'not_built' });
    assert.deepEqual(sliceNeighbourhood(h.repo.root, join(h.stateRoot, 'nope', 'index.json'), ['src/']), { state: 'not_built' });
    assert.equal(sliceNeighbourhood('/definitely/not/a/dir', join(h.stateRoot, 'nope'), ['src/']).state, 'not_built');
  } finally { h.cleanup(); }
});

// ---- the controller ---------------------------------------------------------------------------------------------------------------

test('a real run hands the maker and the checker the neighbourhood when an index was saved, records only sizes, and leaves the base repository untouched', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, files: CODE });
  try {
    const { index } = buildIndex(p.repo.root);
    writeIndexFile(join(p.stateDir, 'lens', 'index.json'), index);
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    const makerText = briefOf(r.calls.maker[0]!)['pack'].text as string;
    const checkerText = briefOf(r.calls.checker[0]!)['pack'].text as string;
    for (const text of [makerText, checkerText]) {
      assert.match(text, /## \[optional\] neighbourhood/);
      assert.match(text, /imported by \(outside the scope\): src\/consumer1\.ts, src\/consumer2\.ts/);
    }
    const ev = p.store.readRun('run-1');
    assert.ok(ev.ok);
    if (!ev.ok) return;
    for (const e of ev.value.filter((x) => x.type === 'pack.built')) assert.ok(!JSON.stringify(e.data).includes('consumer1'), 'no pack text in the log');
  } finally { p.cleanup(); }
});

test('a real run with no saved index gets exactly the packs it got before: no neighbourhood', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, files: CODE });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    assert.ok(!(briefOf(r.calls.maker[0]!)['pack'].text as string).includes('neighbourhood'));
    assert.ok(!(briefOf(r.calls.checker[0]!)['pack'].text as string).includes('neighbourhood'));
  } finally { p.cleanup(); }
});

// ---- survey -----------------------------------------------------------------------------------------------------------------------

function surveyRepo(importers: number): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }),
    'src/auth/session.ts': 'export function session() { return 1; }\n', 'src/auth/login.ts': "import { session } from './session.ts';\nexport const login = session;\n",
    'src/payments/pay.ts': 'export const pay = 1;\n', 'src/util.ts': 'export const u = 1;\n',
    'cmd/main.go': 'package main\n',
  };
  for (let i = 0; i < importers; i++) files[`src/page${i}.ts`] = "import { session } from './auth/session.ts';\nsession();\n";
  files['src/deep.ts'] = "import './page0.ts';\n";
  return files;
}

test('survey adds a labelled blast-radius hint for guard paths many files import from outside, and says what the scan could not see', async () => {
  const h = makeHarness({ key: false, files: surveyRepo(6) });
  try {
    const r = await h.run('survey');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Blast-radius hint \(ADVISORY: a static scan of imports, not a boundary; \d+ TypeScript\/JavaScript\/Python files indexed; not indexed: Go 1\):/);
    assert.match(r.out, /src\/auth\/ {2}imported from 6 files outside it \(7 counting files that import those\)/);
    assert.ok(!/src\/payments\/ {2}imported from/.test(r.out), 'a guard path nothing imports gets no note');
    const j = JSON.parse((await h.run('survey', '--json')).out);
    assert.deepEqual(j.guards.blastHints, [{ path: 'src/auth/', importers: 6, transitive: 7, indexedFiles: 2 }]);
    assert.equal(j.lens.minImporters, 5);
    assert.deepEqual(j.lens.notIndexed, [{ language: 'Go', files: 1 }]);
    assert.equal(j.schemaVersion, 1);
  } finally { h.cleanup(); }
});

test('survey with few importers says nothing new, stays read-only, and runs nothing from the repository', async () => {
  const h = makeHarness({ key: false, files: surveyRepo(2) });
  try {
    const before = { repo: snapshotTree(h.repo.root).digest, state: snapshotTree(h.stateRoot).digest };
    const r = await h.run('survey');
    assert.ok(!r.out.includes('Blast-radius'));
    assert.deepEqual(JSON.parse((await h.run('survey', '--json')).out).guards.blastHints, []);
    assert.equal(snapshotTree(h.repo.root).digest, before.repo);
    assert.equal(snapshotTree(h.stateRoot).digest, before.state);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});
