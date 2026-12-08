// `arcfactory lens ...`: output, exit codes, where the index lives, and what each command may write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotTree } from '../../src/boundary/fixture.ts';
import { lensLocation, findWorkTreeRoot } from '../../src/cli/lensStore.ts';
import { git } from '../workspace/helpers.ts';
import { makeHarness, recipeJson } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { TS_PROJECT } from './helpers.ts';

const PROJECT: Record<string, string> = { ...TS_PROJECT, 'py/m.py': 'def run(): pass\n', 'svc/main.go': 'package main\n', 'svc/util.go': 'package main\n' };

function repo(extra: Record<string, string> = {}): Harness {
  const h = makeHarness({ key: false, files: { ...PROJECT, ...extra } });
  return h;
}
const porcelain = (h: Harness): string => git(h.repo.root, 'status', '--porcelain');
const indexPath = (h: Harness): string => {
  const loc = lensLocation(h.io, h.repo.root);
  if (!loc.ok) throw new Error(loc.error);
  return loc.value.indexPath;
};

test('build saves the index in the private state directory, outside the repository: the work tree stays clean and nothing else is written', async () => {
  const h = repo();
  try {
    assert.equal(porcelain(h), '');
    const repoBefore = snapshotTree(h.repo.root).digest;
    const r = await h.run('lens', 'build');
    assert.equal(r.code, 0, r.err);
    assert.equal(porcelain(h), '', 'git sees no change');
    assert.equal(snapshotTree(h.repo.root).digest, repoBefore, 'not a byte of the repository changed');
    const path = indexPath(h);
    assert.ok(existsSync(path));
    assert.ok(!path.startsWith(h.repo.root), 'the index lives outside the repository');
    assert.match(path.replaceAll('\\', '/'), /\/projects\/lens-[0-9a-f]{8}\/lens\/index\.json$/);
    assert.match(r.out, /^ARCFACTORY LENS: build\nADVISORY: /);
    assert.match(r.out, /Indexed 7 files: 7 scanned, 0 reused/);
    assert.match(r.out, /nothing in the work tree changed/);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
    assert.equal(existsSync(join(h.repo.root, '.arcfactory')), false, 'no .arcfactory directory was created');
  } finally { h.cleanup(); }
});

test('build with a project recipe uses the project\'s own state directory; without one, the "lens" key', async () => {
  const h = repo();
  try {
    assert.equal(lensLocation(h.io, h.repo.root).ok && (lensLocation(h.io, h.repo.root) as { value: { projectId: string } }).value.projectId, 'lens');
    h.write('.arcfactory/project.json', recipeJson());
    const loc = lensLocation(h.io, h.repo.root);
    assert.ok(loc.ok);
    if (!loc.ok) return;
    assert.equal(loc.value.projectId, 'proj-cli');
    assert.equal(loc.value.fromRecipe, true);
    assert.match(loc.value.indexPath.replaceAll('\\', '/'), /\/projects\/proj-cli-[0-9a-f]{8}\/lens\/index\.json$/);
    const r = await h.run('lens', 'build');
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(loc.value.indexPath));
  } finally { h.cleanup(); }
});

test('a second build re-scans nothing; an edit re-scans one file; --full gives the same bytes as the incremental one', async () => {
  const h = repo();
  try {
    await h.run('lens', 'build');
    const first = readFileSync(indexPath(h), 'utf8');
    const again = await h.run('lens', 'build');
    assert.match(again.out, /0 scanned, 7 reused/);
    assert.equal(readFileSync(indexPath(h), 'utf8'), first);
    h.write('src/util.ts', `${TS_PROJECT['src/util.ts']!}export const extra = 3;\n`);
    const edit = await h.run('lens', 'build');
    assert.match(edit.out, /Indexed 7 files: 1 scanned, 6 reused/);
    const incremental = readFileSync(indexPath(h), 'utf8');
    assert.notEqual(incremental, first);
    const full = await h.run('lens', 'build', '--full');
    assert.match(full.out, /7 scanned, 0 reused/);
    assert.equal(readFileSync(indexPath(h), 'utf8'), incremental, 'incremental and full bytes are identical on disk');
  } finally { h.cleanup(); }
});

test('queries never write: with no saved index they build in memory and say so; the state directory is not even created', async () => {
  const h = repo();
  try {
    const before = { repo: snapshotTree(h.repo.root).digest, state: snapshotTree(h.stateRoot).digest };
    for (const argv of [['lens', 'find', 'helper'], ['lens', 'users', 'helper'], ['lens', 'blast', 'src/util.ts'], ['lens', 'route', 'test/app.test.ts', 'src/lib/a.ts'], ['lens', 'find', 'helper', '--json']]) {
      const r = await h.run(...argv);
      assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
      assert.equal(snapshotTree(h.repo.root).digest, before.repo, argv.join(' '));
      assert.equal(snapshotTree(h.stateRoot).digest, before.state, argv.join(' '));
    }
    const r = await h.run('lens', 'find', 'helper');
    assert.match(r.out, /no saved index: built in memory just now \(nothing was written; "arcfactory lens build" saves one\)/);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});

test('with a saved index a query brings it up to date in memory, says so, and still writes nothing', async () => {
  const h = repo();
  try {
    await h.run('lens', 'build');
    const saved = readFileSync(indexPath(h), 'utf8');
    assert.match((await h.run('lens', 'find', 'helper')).out, /the saved index matches the files; 0 scanned, 7 reused/);
    h.write('src/newfile.ts', "import { helper } from './util.ts';\nexport const n = helper;\n");
    const r = await h.run('lens', 'users', 'helper');
    assert.match(r.out, /src\/newfile\.ts:1/, 'the new file is seen');
    assert.match(r.out, /the saved index was behind the files and was brought up to date in memory \(nothing was written; "arcfactory lens build" saves it\); 1 scanned, 7 reused/);
    assert.equal(readFileSync(indexPath(h), 'utf8'), saved, 'the saved bytes did not change');
  } finally { h.cleanup(); }
});

test('a damaged saved index is ignored with the reason, and the answer is built in memory', async () => {
  const h = repo();
  try {
    await h.run('lens', 'build');
    writeFileSync(indexPath(h), '{"schema":"arcfactory.lens.index/1","scanner":"lens-scan/1","files":[],"indexHash":"x","coverage":{},"limits":{}}');
    const r = await h.run('lens', 'find', 'helper');
    assert.equal(r.code, 0);
    assert.match(r.out, /the saved index was ignored \(its content does not match its own hash \(edited or damaged\)\) and one was built in memory/);
    assert.match(r.out, /function helper/);
    writeFileSync(indexPath(h), 'not json');
    assert.match((await h.run('lens', 'find', 'helper')).out, /ignored \(it is not valid JSON\)/);
  } finally { h.cleanup(); }
});

test('every answer carries the advisory label and the coverage: files indexed, languages not indexed, skipped counts', async () => {
  const h = repo({ 'src/app.min.js': 'var a=1;' });
  try {
    for (const argv of [['lens', 'find', 'helper'], ['lens', 'users', 'src/util.ts'], ['lens', 'blast', 'src/util.ts'], ['lens', 'route', 'test/app.test.ts', 'src/util.ts'], ['lens', 'find', 'nothing-here'], ['lens', 'route', 'src/util.ts', 'py/m.py']]) {
      const r = await h.run(...argv);
      assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
      assert.match(r.out, /^ARCFACTORY LENS: /, argv.join(' '));
      assert.match(r.out, /ADVISORY: a static, name-based index.*not a boundary and not evidence for any gate/, argv.join(' '));
      assert.match(r.out, /indexed: 7 files \(TypeScript\/JavaScript 6, Python 1\)/, argv.join(' '));
      assert.match(r.out, /not indexed: Go 2 files \(no graph at all for these; an empty answer about them means "not looked at"\)/, argv.join(' '));
      assert.match(r.out, /skipped: 1 minified or bundled; directories not walked: \.git/, argv.join(' '));
      assert.match(r.out, /imports: \d+ seen; \d+ resolved to a repo file, 0 ambiguous/, argv.join(' '));
    }
  } finally { h.cleanup(); }
});

test('find, users, blast and route print what they found', async () => {
  const h = repo();
  try {
    const find = await h.run('lens', 'find', 'helper');
    assert.match(find.out, /Definitions \(1\):\n {2}function helper {2}src\/util\.ts:1/);
    const users = await h.run('lens', 'users', 'alpha');
    assert.match(users.out, /Users of function alpha \(src\/lib\/a\.ts:1\)/);
    assert.match(users.out, /src\/app\.ts:2 {2}import "\.\/lib\/index\.ts" {2}\[alpha\]/);
    assert.match(users.out, /src\/app\.ts {2}alpha\(\) at line 3/);
    const blast = await h.run('lens', 'blast', 'src/lib/a.ts');
    assert.match(blast.out, /Blast radius of src\/lib\/a\.ts: 3 files import it, directly or through other files/);
    assert.match(blast.out, /depth 1: 1 file\n {4}src\/lib\/index\.ts\n {2}depth 2: 1 file\n {4}src\/app\.ts\n {2}depth 3: 1 file\n {4}test\/app\.test\.ts/);
    const route = await h.run('lens', 'route', 'test/app.test.ts', 'src/lib/a.ts');
    assert.match(route.out, /test\/app\.test\.ts reaches src\/lib\/a\.ts through 3 imports:/);
    assert.match(route.out, /src\/app\.ts:2 {2}imports "\.\/lib\/index\.ts" {2}->  src\/lib\/index\.ts/);
    const none = await h.run('lens', 'route', 'src/util.ts', 'src/lib/b.ts');
    assert.equal(none.code, 0);
    assert.match(none.out, /no static route found between src\/util\.ts and src\/lib\/b\.ts/);
    assert.match(none.out, /does not mean they are independent/);
  } finally { h.cleanup(); }
});

test('blast says when its output is capped and when the depth limit stopped it', async () => {
  const files: Record<string, string> = { 'core.ts': 'export const c = 1;\n' };
  for (let i = 0; i < 12; i++) files[`u${i}.ts`] = "import './core.ts';\n";
  files['far.ts'] = "import './u0.ts';\n";
  const h = repo(files);
  try {
    const r = await h.run('lens', 'blast', 'core.ts', '--limit', '5');
    assert.match(r.out, /13 files import it/);
    assert.match(r.out, /depth 1: 12 files \(5 listed\)/);
    assert.match(r.out, /Output is capped at 5 listed files of 13; the counts per depth are complete\. Use --limit N to list more\./);
    const d = await h.run('lens', 'blast', 'core.ts', '--depth', '1');
    assert.match(d.out, /The depth limit stopped the search while more importers remained/);
  } finally { h.cleanup(); }
});

test('--json prints one document with schemaVersion, the advisory label, the answer and the coverage', async () => {
  const h = repo();
  try {
    const j = JSON.parse((await h.run('lens', 'users', 'alpha', '--json')).out);
    assert.equal(j.schemaVersion, 1);
    assert.match(j.advisory, /^ADVISORY: /);
    assert.equal(j.tool, 'users');
    assert.equal(j.status, 'ok');
    assert.deepEqual(j.target, { kind: 'symbol', def: { path: 'src/lib/a.ts', name: 'alpha', kind: 'function', line: 1 } });
    assert.ok(j.importers.length > 0 && j.callers.length > 0);
    assert.deepEqual(j.coverage.notIndexed, [{ language: 'Go', files: 2 }]);
    assert.equal(j.index.saved, 'none');
    const b = JSON.parse((await h.run('lens', 'build', '--json')).out);
    assert.equal(b.tool, 'build');
    assert.equal(b.files, 7);
    assert.equal(b.scanned, 7);
    assert.match(b.indexHash, /^[0-9a-f]{64}$/);
  } finally { h.cleanup(); }
});

test('exit codes: ambiguous 2 with candidates, unknown file or symbol 1 in the five-line shape, refused path 1, find with no match 0, usage 3', async () => {
  const h = repo({ 'a/dup.ts': 'export function twin() {}\n', 'b/dup.ts': 'export function twin() {}\n' });
  try {
    const amb = await h.run('lens', 'users', 'twin');
    assert.equal(amb.code, 2);
    assert.match(amb.out, /several things match; none was chosen\. Name one exactly \(a path, or path#symbol\)\.\n {2}function twin in a\/dup\.ts:1\n {2}function twin in b\/dup\.ts:1/);
    assert.equal((await h.run('lens', 'users', 'a/dup.ts#twin')).code, 0);
    assert.equal(JSON.parse((await h.run('lens', 'users', 'twin', '--json')).out).status, 'ambiguous');

    const unknown = await h.run('lens', 'blast', 'src/nope.ts');
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /^error: .*not in the index\nstage: lens blast\nwork changed: no\ncandidate: none\nnext: Check the spelling with "arcfactory lens find <name>"; only TypeScript\/JavaScript and Python files are indexed\.\n$/);
    const go = await h.run('lens', 'users', 'svc/main.go');
    assert.equal(go.code, 1);
    assert.match(go.err, /svc\/main\.go is Go source: that language is not indexed, so the lens has no graph for it/);

    for (const bad of ['../outside.ts', '/etc/passwd', 'C:\\Windows\\x.ts', '\\\\server\\share\\x.ts']) {
      const r = await h.run('lens', 'blast', bad);
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /^error: .*\nstage: lens blast\nwork changed: no\ncandidate: none\nnext: Give a path relative to the repository root/, bad);
    }
    assert.equal((await h.run('lens', 'find', 'zzz-not-there')).code, 0);
    assert.equal((await h.run('lens', 'find', '../x')).code, 1);

    for (const argv of [['lens'], ['lens', 'frob'], ['lens', 'find'], ['lens', 'find', 'a', 'b'], ['lens', 'blast'], ['lens', 'route', 'a'], ['lens', 'users', 'x', '--depth', '2'], ['lens', 'blast', 'src/util.ts', '--depth', '0'], ['lens', 'blast', 'src/util.ts', '--limit', 'many'], ['lens', 'build', 'extra'], ['lens', 'mcp', 'extra'], ['lens', 'find', 'x', '--colour']]) {
      const r = await h.run(...argv);
      assert.equal(r.code, 3, argv.join(' '));
      assert.match(r.err, /^error: /, argv.join(' '));
      assert.match(r.err, /usage: arcfactory lens build/, argv.join(' '));
    }
  } finally { h.cleanup(); }
});

test('--help prints the usage with the advisory statement and the exit codes', async () => {
  const h = repo();
  try {
    const r = await h.run('lens', '--help');
    assert.equal(r.code, 0);
    assert.match(r.out, /^usage: arcfactory lens build \[--full\] \[--json\]/);
    assert.match(r.out, /ADVISORY\. It is our own line scan/);
    assert.match(r.out, /Exit 0: answered/);
    assert.match(r.out, /lens_find, lens_users, lens_blast, lens_route and lens_coverage/);
  } finally { h.cleanup(); }
});

test('run from a subdirectory it still indexes the repository root; outside a repository it fails in the five-line shape', async () => {
  const h = repo();
  try {
    h.io.cwd = join(h.repo.root, 'src', 'lib');
    const r = await h.run('lens', 'find', 'helper');
    assert.equal(r.code, 0);
    assert.match(r.out, /src\/util\.ts:1/);
    assert.equal(findWorkTreeRoot(h.io.cwd), h.repo.root);
    const bare = join(h.stateRoot, 'not-a-repo');
    mkdirSync(bare, { recursive: true });
    h.io.cwd = bare;
    const out = await h.run('lens', 'find', 'x');
    assert.equal(out.code, 1);
    assert.match(out.err, /^error: .* is not inside a Git work tree\nstage: lens find\nwork changed: no\ncandidate: none\nnext: Run arcfactory from inside the repository you want to index\.\n$/);
  } finally { h.cleanup(); }
});

test('a linked worktree (its .git is a file) is found as a root', async () => {
  const h = repo();
  try {
    const wt = join(h.stateRoot, 'wt');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: /somewhere/else\n');
    assert.equal(findWorkTreeRoot(wt) !== null, true);
  } finally { h.cleanup(); }
});

test('with nowhere to put the index, build refuses in the five-line shape and queries still answer from memory', async () => {
  const h = repo();
  try {
    h.io.env = { PATH: process.env['PATH'] };
    const b = await h.run('lens', 'build');
    assert.equal(b.code, 1);
    assert.match(b.err, /^error: cannot locate the state directory.*\nstage: lens build\nwork changed: no\n/);
    const q = await h.run('lens', 'find', 'helper');
    assert.equal(q.code, 0);
    assert.match(q.out, /no saved index/);
  } finally { h.cleanup(); }
});

test('file names with control characters reach the terminal and the JSON as visible escapes', async (t) => {
  if (process.platform === 'win32') { t.skip('Windows file names cannot contain control characters'); return; }
  const h = repo();
  try {
    writeFileSync(join(h.repo.root, 'src', 'evil\u001b[31m\u202e.ts'), 'export function evil() {}\n');
    for (const argv of [['lens', 'find', 'evil'], ['lens', 'find', 'evil', '--json'], ['lens', 'blast', 'src/util.ts']]) {
      const r = await h.run(...argv);
      assert.ok(!r.out.includes('\u001b'), argv.join(' '));
      assert.ok(!r.out.includes('\u202e'), argv.join(' '));
    }
    assert.match((await h.run('lens', 'find', 'evil')).out, /src\/evil\\x1b\[31m\\u202e\.ts/);
  } finally { h.cleanup(); }
});
