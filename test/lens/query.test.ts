// Questions over the index: find, users, blast, route, targets, path confinement, the slice neighbourhood and the survey hint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blast, blastHints, find, neighbourhood, resolveTarget, route, users } from '../../src/lens/query.ts';
import { confinePath } from '../../src/lens/paths.ts';
import { inScope, scopeMatcher } from '../../src/lens/scope.ts';
import { scopeViolations } from '../../src/workspace/index.ts';
import { fixture, TS_PROJECT } from './helpers.ts';

test('find: exact symbol names and file names, several definitions are all listed, near misses are labelled as not matches', () => {
  const f = fixture({ 'a/util.ts': 'export function dup() {}\n', 'b/util.ts': 'export function dup() {}\nexport const only = 1;\n', 'c.py': 'def dup(): pass\n' });
  try {
    const g = f.graph();
    const r = find(g, 'dup');
    assert.deepEqual(r.symbols.map((d) => `${d.path}:${d.line}`), ['a/util.ts:1', 'b/util.ts:1', 'c.py:1']);
    assert.deepEqual(find(g, 'util.ts').files.map((x) => x.path), ['a/util.ts', 'b/util.ts']);
    assert.deepEqual(find(g, 'b/util.ts').files.map((x) => x.path), ['b/util.ts']);
    const none = find(g, 'Dup');
    assert.deepEqual([none.files.length, none.symbols.length, none.similar.map((d) => d.name)], [0, 0, ['dup', 'dup', 'dup']]);
    assert.ok(find(g, '../etc/passwd').refused);
  } finally { f.cleanup(); }
});

test('users of a file: importers with line and kind, through re-exports and type-only; ambiguous imports are listed as possible, not as users', () => {
  const f = fixture({
    ...TS_PROJECT, 'src/types.ts': 'export type T = 1;\n', 'src/ty.ts': "import type { T } from './types.ts';\n",
    'src/amb.ts': "import './dupe';\n", 'src/dupe.ts': '', 'src/dupe.tsx': '',
  });
  try {
    const g = f.graph();
    const u = users(g, { kind: 'file', path: 'src/lib/a.ts' });
    assert.deepEqual(u.importers.map((i) => [i.path, i.line, i.kind]), [['src/lib/index.ts', 1, 'export-from']]);
    assert.deepEqual(users(g, { kind: 'file', path: 'src/types.ts' }).importers.map((i) => [i.path, i.typeOnly]), [['src/ty.ts', true]]);
    const d = users(g, { kind: 'file', path: 'src/dupe.ts' });
    assert.deepEqual([d.importers.length, d.maybe.map((m) => m.path)], [0, ['src/amb.ts']]);
  } finally { f.cleanup(); }
});

test('users of a symbol: importers that bind it (through a re-export chain, with renames) and callers that resolved to exactly it', () => {
  const f = fixture({
    ...TS_PROJECT,
    'src/other.ts': "import { alpha as al } from './lib/index.ts';\nimport { helper } from './util.ts';\nal();\n",
    'src/star.ts': "import { beta } from './lib/index.ts';\nbeta();\n",
  });
  try {
    const g = f.graph();
    const t = resolveTarget(g, 'alpha');
    assert.equal(t.kind, 'symbol');
    const u = users(g, (t as { kind: 'symbol'; def: never }));
    assert.deepEqual(u.importers.map((i) => [i.path, i.names]), [['src/app.ts', ['alpha']], ['src/lib/index.ts', ['re-export alpha']], ['src/other.ts', ['alpha as al']]]);
    assert.deepEqual(u.callers.map((c) => [c.path, c.name]), [['src/app.ts', 'alpha'], ['src/other.ts', 'al']]);
    const b = users(g, resolveTarget(g, 'beta') as { kind: 'symbol'; def: never });
    assert.deepEqual(b.importers.map((i) => i.path), ['src/star.ts'], 'through "export * from"');
  } finally { f.cleanup(); }
});

test('targets: a name with several definitions is ambiguous with every candidate; path#symbol picks one; a not-indexed language says so', () => {
  const f = fixture({ 'a.ts': 'export function dup() {}\n', 'b.ts': 'export function dup() {}\n', 'x.go': 'package x\n', 'sub/a.ts': '' });
  try {
    const g = f.graph();
    const amb = resolveTarget(g, 'dup');
    assert.equal(amb.kind, 'ambiguous');
    assert.deepEqual((amb as { candidates: Array<{ kind: string; def?: { path: string } }> }).candidates.map((c) => c.def?.path), ['a.ts', 'b.ts']);
    assert.equal(resolveTarget(g, 'b.ts#dup').kind, 'symbol');
    assert.equal(resolveTarget(g, 'a.ts#nope').kind, 'none');
    const go = resolveTarget(g, 'x.go');
    assert.equal(go.kind, 'none');
    assert.match((go as { reason: string }).reason, /Go source: that language is not indexed/);
    assert.equal(resolveTarget(g, 'a.ts', { want: 'file' }).kind, 'ambiguous', 'a.ts and sub/a.ts both end in a.ts');
    assert.equal(resolveTarget(g, 'sub\\a.ts').kind, 'file', 'backslashes are accepted');
    assert.equal(resolveTarget(g, '../x.ts').kind, 'refused');
  } finally { f.cleanup(); }
});

test('blast: transitive importers by depth with counts, cycles do not loop, the listing is capped and says so, the depth limit says so', () => {
  const f = fixture({
    'core.ts': 'export const c = 1;\n', 'l1a.ts': "import './core.ts';\n", 'l1b.ts': "import './core.ts';\nimport './l2.ts';\n", 'l2.ts': "import './l1a.ts';\n", 'l3.ts': "import './l2.ts';\n",
    'cyc.ts': "import './core.ts';\nimport './cyc2.ts';\n", 'cyc2.ts': "import './cyc.ts';\n", 'amb.ts': "import './m';\n", 'm.ts': "import './core.ts';\n", 'm.tsx': '',
  });
  try {
    const g = f.graph();
    const b = blast(g, 'core.ts');
    assert.deepEqual(b.levels.map((l) => [l.depth, l.files]), [[1, ['cyc.ts', 'l1a.ts', 'l1b.ts', 'm.ts']], [2, ['cyc2.ts', 'l2.ts']], [3, ['l3.ts']]]);
    assert.equal(b.total, 7);
    assert.equal(b.truncated, false);
    assert.equal(b.ambiguousMayAdd, 1, 'amb.ts imports ./m, which could be m.ts (reached) or m.tsx');
    const capped = blast(g, 'core.ts', { limit: 3 });
    assert.deepEqual([capped.total, capped.listed, capped.truncated], [7, 3, true]);
    assert.deepEqual(capped.levels.map((l) => l.count), [4, 2, 1], 'counts stay complete when the listing is capped');
    const shallow = blast(g, 'core.ts', { depth: 1 });
    assert.deepEqual([shallow.total, shallow.depthLimited], [4, true]);
    assert.deepEqual(blast(g, 'l3.ts').levels, []);
  } finally { f.cleanup(); }
});

test('route: shortest import chain, the reverse direction when only that holds, and "no route" with nothing invented', () => {
  const f = fixture({
    'a.ts': "import './b.ts';\nimport './c.ts';\n", 'b.ts': "import './d.ts';\n", 'c.ts': "import './x.ts';\nimport './d.ts';\n", 'd.ts': "import './e.ts';\n", 'e.ts': '', 'x.ts': "import './d.ts';\n", 'island.ts': '',
  });
  try {
    const g = f.graph();
    const r = route(g, 'a.ts', 'e.ts');
    assert.deepEqual(r.path, ['a.ts', 'b.ts', 'd.ts', 'e.ts'], 'ties go to the alphabetically first neighbour');
    assert.deepEqual(r.hops.map((h) => [h.from, h.line, h.spec]), [['a.ts', 1, './b.ts'], ['b.ts', 1, './d.ts'], ['d.ts', 1, './e.ts']]);
    assert.equal(r.direction, 'forward');
    const back = route(g, 'e.ts', 'a.ts');
    assert.deepEqual([back.found, back.direction, back.path], [true, 'reverse', ['a.ts', 'b.ts', 'd.ts', 'e.ts']]);
    assert.equal(route(g, 'a.ts', 'island.ts').found, false);
    assert.deepEqual(route(g, 'a.ts', 'a.ts').path, ['a.ts']);
  } finally { f.cleanup(); }
});

test('path confinement: traversal, absolute paths outside the root, drive letters, UNC, control characters and colons are refused; paths inside the root are made relative', () => {
  const root = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
  const inside = process.platform === 'win32' ? 'C:\\work\\repo\\src\\a.ts' : '/work/repo/src/a.ts';
  for (const bad of ['../x', '../../etc/passwd', 'a/../../x', '/etc/passwd', '\\\\server\\share\\x', '//server/share/x', 'C:\\Windows\\x', 'c:/windows/x', 'C:x', '\\\\?\\C:\\x', 'a\u0000b', 'a\nb', 'a/b:stream', '', '..', '/work/repo-evil/a.ts', 'x'.repeat(1100)]) {
    assert.equal(confinePath(bad, root).ok, false, JSON.stringify(bad));
  }
  assert.equal(confinePath(5 as unknown as string).ok, false);
  assert.deepEqual(confinePath('src/./a.ts', root), { ok: true, rel: 'src/a.ts' });
  assert.deepEqual(confinePath('src\\x\\..\\a.ts', root), { ok: true, rel: 'src/a.ts' });
  assert.deepEqual(confinePath(inside, root), { ok: true, rel: 'src/a.ts' });
  assert.equal(confinePath(inside).ok, false, 'without a root an absolute path is refused');
});

test('scope matching follows the same entry shapes as the controller: file, whole-segment directory, globs', () => {
  const paths = ['src/a.ts', 'src/auth/login.ts', 'src/authority/x.ts', 'src/deep/er/b.ts', 'test/a.test.ts'];
  assert.deepEqual(inScope(paths, ['src/auth']), ['src/auth/login.ts']);
  assert.deepEqual(inScope(paths, ['src/auth/']), ['src/auth/login.ts']);
  assert.deepEqual(inScope(paths, ['src/a.ts']), ['src/a.ts']);
  assert.deepEqual(inScope(paths, ['src/**/*.ts']), ['src/a.ts', 'src/auth/login.ts', 'src/authority/x.ts', 'src/deep/er/b.ts']);
  assert.deepEqual(inScope(paths, ['src/*.ts']), ['src/a.ts']);
  assert.equal(scopeMatcher('../x'), null);
  assert.equal(scopeMatcher('/abs'), null);
  // agrees with the controller's own scope check on a spread of entries
  for (const entry of ['src/auth', 'src/*.ts', 'src/**', 'src/**/b.ts', 'test/', 'src/a.ts']) {
    assert.deepEqual(inScope(paths, [entry]), paths.filter((p) => scopeViolations([p], [entry]).length === 0), entry);
  }
});

test('neighbourhood: outside-the-scope imports and importers of scope files, ranked, capped, deterministic, with expand commands; nothing in scope gives no text', () => {
  const files: Record<string, string> = { 'src/feat/core.ts': "import { u } from '../shared/u.ts';\nexport const c = u;\n", 'src/shared/u.ts': 'export const u = 1;\n' };
  for (let i = 0; i < 8; i++) files[`src/consumer${i}.ts`] = "import { c } from './feat/core.ts';\n";
  const f = fixture(files);
  try {
    const g = f.graph();
    const n = neighbourhood(g, ['src/feat/']);
    assert.equal(n.state, 'ok');
    if (n.state !== 'ok') return;
    assert.equal(n.scopeFiles, 1);
    assert.match(n.text, /imports \(outside the scope\): src\/shared\/u\.ts/);
    assert.match(n.text, /imported by \(outside the scope\): src\/consumer0\.ts, src\/consumer1\.ts, src\/consumer2\.ts, src\/consumer3\.ts, src\/consumer4\.ts, and 3 more/);
    assert.match(n.text, /expand: arcfactory lens users src\/feat\/core\.ts \| arcfactory lens blast src\/feat\/core\.ts/);
    assert.match(n.text, /coverage: 10 files indexed/);
    assert.equal(neighbourhood(g, ['src/feat/']).state === 'ok' && (neighbourhood(g, ['src/feat/']) as { text: string }).text, n.text, 'deterministic');
    assert.equal(n.source, `lens index ${g.index.indexHash.slice(0, 12)} (static scan, advisory)`);
    assert.equal(neighbourhood(g, ['docs/']).state, 'empty');
    const full = neighbourhood(g, ['src/feat/'], { full: true });
    assert.ok(full.state === 'ok' && full.text.includes('src/consumer7.ts') && !full.text.includes('3 more'));
  } finally { f.cleanup(); }
});

test('blast-radius hints: only guard paths whose outside importers reach the threshold, directories and files, ranked', () => {
  const files: Record<string, string> = { 'src/auth/session.ts': 'export const s = 1;\n', 'src/auth/login.ts': "import './session.ts';\n", 'src/payments/pay.ts': 'export const p = 1;\n', 'src/lonely.ts': '' };
  for (let i = 0; i < 6; i++) files[`src/page${i}.ts`] = "import './auth/session.ts';\n";
  files['src/page0b.ts'] = "import './page0.ts';\n";
  files['src/uses-pay.ts'] = "import './payments/pay.ts';\n";
  const f = fixture(files);
  try {
    const g = f.graph();
    const h = blastHints(g, ['src/auth/', 'src/payments/', 'src/auth/session.ts', 'src/lonely.ts', 'package.json', 'src/missing/']);
    assert.deepEqual(h.map((x) => [x.path, x.importers, x.transitive]), [['src/auth/session.ts', 7, 8], ['src/auth/', 6, 7]]);
    assert.deepEqual(blastHints(g, ['src/payments/'], { min: 1 }).map((x) => x.importers), [1]);
  } finally { f.cleanup(); }
});
