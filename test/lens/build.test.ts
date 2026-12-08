// Building the index: determinism, incremental equals full, resolution, ambiguity, coverage reporting and the file-handling rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildIndex, indexIsIntact, serializeIndex } from '../../src/lens/build.ts';
import { bytesOf, fixture, TS_PROJECT } from './helpers.ts';
import type { Fixture } from './helpers.ts';
import { sha256 } from '../../src/lens/text.ts';

const file = (f: Fixture, path: string) => f.index().files.find((x) => x.path === path)!;

// ---- determinism -----------------------------------------------------------------------------------------------------------------

test('determinism: the same content gives the same bytes and hash, however and wherever it was written, and no timestamp or path is in it', async () => {
  const a = fixture();
  const b = fixture();
  try {
    const entries = Object.entries({ ...TS_PROJECT, 'py/m.py': 'import os\ndef run(): pass\n', 'notes.md': '# n\n', 'svc/main.go': 'package main\n' });
    for (const [k, v] of entries) a.write(k, v);
    for (const [k, v] of [...entries].reverse()) { await new Promise((r) => setTimeout(r, 3)); b.write(k, v); }
    const x = bytesOf(a.index());
    const y = bytesOf(b.index());
    assert.equal(x, y);
    assert.equal(a.index().indexHash, b.index().indexHash);
    assert.equal(x, bytesOf(a.index()), 'building twice is stable');
    assert.ok(!x.includes(a.root), 'no absolute path in the index');
    assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:/.test(x), 'no timestamp in the index');
    assert.equal(indexIsIntact(a.index()), true);
    assert.equal(x.endsWith('\n'), true);
    assert.ok(x.indexOf('"coverage"') < x.indexOf('"files"') && x.indexOf('"files"') < x.indexOf('"indexHash"'), 'keys are in sorted order');
  } finally { a.cleanup(); b.cleanup(); }
});

test('determinism: a changed file changes the hash; touching a file without changing it does not', () => {
  const f = fixture(TS_PROJECT);
  try {
    const h0 = f.index().indexHash;
    f.write('src/util.ts', TS_PROJECT['src/util.ts']!);
    assert.equal(f.index().indexHash, h0);
    f.write('src/util.ts', `${TS_PROJECT['src/util.ts']!}export const more = 3;\n`);
    assert.notEqual(f.index().indexHash, h0);
  } finally { f.cleanup(); }
});

test('CRLF, a BOM and a lone CR do not change the index: the same source on Windows and Linux checkouts gives the same hash', () => {
  const lf = fixture();
  const crlf = fixture();
  try {
    const src = "import { b } from './b.ts';\nexport function a() { return b(); }\n";
    lf.write('a.ts', src); lf.write('b.ts', 'export function b() {}\n');
    crlf.write('a.ts', `﻿${src.replace(/\n/g, '\r\n')}`); crlf.write('b.ts', 'export function b() {}\r\n');
    assert.equal(lf.index().indexHash, crlf.index().indexHash);
    assert.equal(file(crlf, 'a.ts').symbols[0]!.line, 2);
    assert.deepEqual(file(crlf, 'a.ts').imports[0]!.to, ['b.ts']);
    crlf.write('c.py', 'import a\r\ndef c(): pass\r\n');
    assert.equal(file(crlf, 'c.py').symbols[0]!.line, 2);
  } finally { lf.cleanup(); crlf.cleanup(); }
});

// ---- incremental equals full -------------------------------------------------------------------------------------------------------

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const STEMS = ['alpha', 'beta', 'gamma', 'delta', 'eps', 'zeta', 'eta', 'theta'];
function tsSource(r: () => number, stem: string): string {
  const out: string[] = [];
  for (let k = 0; k < Math.floor(r() * 3); k++) { const o = STEMS[Math.floor(r() * STEMS.length)]!; out.push(`import { fn_${o}_0 } from './${o}';`); }
  if (r() < 0.2) out.push(`export * from './${STEMS[Math.floor(r() * STEMS.length)]!}';`);
  for (let k = 0; k < 1 + Math.floor(r() * 2); k++) out.push(`export function fn_${stem}_${k}() { return ${r() < 0.5 ? 'fn_alpha_0()' : '1'}; }`);
  return `${out.join('\n')}\n`;
}

test('incremental equals full: after edits, adds, deletes and renames (random, seeded) the updated index is byte-identical to a rebuild, and only changed files are re-scanned', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const r = rng(seed);
    const f = fixture();
    try {
      for (const stem of STEMS.slice(0, 5)) f.write(`src/${stem}.ts`, tsSource(r, stem));
      f.write('py/one.py', 'from .two import t\ndef one(): return t()\n'); f.write('py/two.py', 'def t(): pass\n'); f.write('py/__init__.py', '');
      let prev = f.index();
      for (let step = 0; step < 24; step++) {
        const present = prev.files.map((x) => x.path).filter((p) => p.startsWith('src/'));
        const op = r();
        const stem = STEMS[Math.floor(r() * STEMS.length)]!;
        if (op < 0.35) f.write(`src/${stem}.ts`, tsSource(r, stem));                                                       // edit or add
        else if (op < 0.5 && present.length > 2) f.remove(present[Math.floor(r() * present.length)]!);                    // delete
        else if (op < 0.7 && present.length > 1) { const from = present[Math.floor(r() * present.length)]!; const to = `src/${stem}_${step}.ts`; f.move(from, to); } // rename
        else if (op < 0.8) f.write('py/two.py', `def t(): pass\ndef extra_${step}(): pass\n`);
        else if (op < 0.9) f.write(`src/${stem}.js`, `export function js_${step}() {}\n`);                               // makes './stem' ambiguous
        else f.write(`src/${stem}.ts`, tsSource(r, stem));
        const inc = buildIndex(f.root, { prev });
        const full = buildIndex(f.root);
        assert.equal(serializeIndex(inc.index), serializeIndex(full.index), `seed ${seed} step ${step}`);
        const before = new Map(prev.files.map((x) => [x.path, x.hash] as const));
        const changed = full.index.files.filter((x) => before.get(x.path) !== x.hash).length;
        assert.equal(inc.stats.scanned, changed, `seed ${seed} step ${step}: re-scanned exactly the changed files`);
        assert.equal(inc.stats.scanned + inc.stats.reused, full.index.files.length);
        prev = inc.index;
      }
    } finally { f.cleanup(); }
  }
});

test('incremental equals full where the change is in ANOTHER file: a new file resolves an old import, a deletion breaks one', () => {
  const f = fixture({ 'a.ts': "import { x } from './later.ts';\nexport function a() { return x(); }\n" });
  try {
    let prev = f.index();
    assert.equal(prev.files[0]!.imports[0]!.res, 'missing');
    f.write('later.ts', 'export function x() {}\n');
    let inc = buildIndex(f.root, { prev });
    assert.equal(inc.stats.scanned, 1, 'only the new file was scanned');
    assert.equal(inc.index.files.find((x) => x.path === 'a.ts')!.imports[0]!.res, 'file');
    assert.equal(inc.index.files.find((x) => x.path === 'a.ts')!.calls[0]!.to, 'later.ts#x', 'the unchanged caller is now linked');
    assert.equal(serializeIndex(inc.index), serializeIndex(buildIndex(f.root).index));
    prev = inc.index;
    f.remove('later.ts');
    inc = buildIndex(f.root, { prev });
    assert.equal(inc.stats.scanned, 0);
    assert.equal(inc.index.files[0]!.imports[0]!.res, 'missing');
    assert.equal(serializeIndex(inc.index), serializeIndex(buildIndex(f.root).index));
  } finally { f.cleanup(); }
});

test('a saved index from another scanner version, or built under other limits, is not reused', () => {
  const f = fixture(TS_PROJECT);
  try {
    const prev = f.index();
    assert.equal(buildIndex(f.root, { prev: { ...prev, scanner: 'lens-scan/0' } }).stats.reused, 0);
    assert.equal(buildIndex(f.root, { prev, maxFileBytes: 1000 }).stats.reused, 0);
    assert.equal(buildIndex(f.root, { prev }).stats.scanned, 0);
  } finally { f.cleanup(); }
});

// ---- resolution ------------------------------------------------------------------------------------------------------------------

test('imports resolve to repo files: extensions, directory index, the .js to .ts convention, re-exports; packages are external', () => {
  const f = fixture({
    'src/a.ts': "import './b';\nimport './dir';\nimport './c.js';\nimport './data.json';\nimport 'lodash';\nimport 'node:fs';\nimport '../outside';\nimport './nope';\nimport '@alias/x';\n",
    'src/b.ts': '', 'src/dir/index.ts': '', 'src/c.ts': '', 'src/data.json': '{}',
  });
  try {
    const m = Object.fromEntries(file(f, 'src/a.ts').imports.map((i) => [i.spec, [i.res, i.to]] as const));
    assert.deepEqual(m['./b'], ['file', ['src/b.ts']]);
    assert.deepEqual(m['./dir'], ['file', ['src/dir/index.ts']]);
    assert.deepEqual(m['./c.js'], ['file', ['src/c.ts']]);
    assert.deepEqual(m['./data.json'], ['unindexed', []]);
    assert.deepEqual(m['lodash'], ['external', []]);
    assert.deepEqual(m['node:fs'], ['external', []]);
    assert.deepEqual(m['../outside'], ['missing', []], 'a path that climbs out of the repo resolves to nothing');
    assert.deepEqual(m['./nope'], ['missing', []]);
    assert.deepEqual(m['@alias/x'], ['external', []], 'path aliases are not resolved (stated limit)');
    const c = f.index().coverage.imports;
    assert.deepEqual([c.total, c.file, c.external, c.unindexed, c.missing, c.ambiguous], [9, 3, 3, 1, 2, 0]);
  } finally { f.cleanup(); }
});

test('ambiguity: an import that several files could satisfy is a candidates list, never a guess, and is not an edge', () => {
  const f = fixture({ 'a.ts': "import { x } from './m';\nx();\n", 'm.ts': 'export function x() {}\n', 'm.tsx': 'export function x() {}\n', 'b.ts': "import './m';\n" });
  try {
    const i = file(f, 'a.ts').imports[0]!;
    assert.equal(i.res, 'ambiguous');
    assert.deepEqual(i.to, []);
    assert.deepEqual(i.candidates, ['m.ts', 'm.tsx']);
    assert.equal(file(f, 'a.ts').calls[0]!.to, undefined, 'the call is not linked through an ambiguous import');
    const g = f.graph();
    assert.deepEqual(g.reverse.get('m.ts') ?? [], [], 'no importer edge is claimed');
    assert.equal(f.index().coverage.imports.ambiguous, 2);
  } finally { f.cleanup(); }
});

test('ambiguity: a name defined in two star re-exports gives candidates for the call, not a pick', () => {
  const f = fixture({
    'use.ts': "import { dup } from './barrel.ts';\nexport function go() { return dup(); }\n",
    'barrel.ts': "export * from './one.ts';\nexport * from './two.ts';\n",
    'one.ts': 'export function dup() {}\n', 'two.ts': 'export function dup() {}\n',
  });
  try {
    const call = file(f, 'use.ts').calls.find((c) => c.name === 'dup')!;
    assert.equal(call.to, undefined);
    assert.deepEqual(call.candidates, ['one.ts#dup', 'two.ts#dup']);
    assert.equal(f.index().coverage.calls.ambiguous, 1);
  } finally { f.cleanup(); }
});

test('calls link only through evidence: local definition, import binding (through re-export chains), namespace qualifier; a same-named function elsewhere is not a match', () => {
  const f = fixture({
    'app.ts': "import { alpha } from './lib/index.ts';\nimport * as ns from './lib/b.ts';\nimport { renamed as r } from './lib/index.ts';\nfunction own() {}\nexport function main() { own(); alpha(); ns.beta(); r(); beta(); }\n",
    'lib/index.ts': "export { alpha } from './a.ts';\nexport { alpha as renamed } from './a.ts';\n",
    'lib/a.ts': 'export function alpha() {}\n', 'lib/b.ts': 'export function beta() {}\n',
    'other.ts': 'export function own() {}\nexport function beta() {}\n',
  });
  try {
    const calls = Object.fromEntries(file(f, 'app.ts').calls.map((c) => [`${c.qual ? `${c.qual}.` : ''}${c.name}`, c.to ?? c.candidates ?? null] as const));
    assert.equal(calls['own'], 'app.ts#own');
    assert.equal(calls['alpha'], 'lib/a.ts#alpha', 'followed through the re-export');
    assert.equal(calls['ns.beta'], 'lib/b.ts#beta');
    assert.equal(calls['r'], 'lib/a.ts#alpha', 'followed through the rename');
    assert.ok(!('beta' in calls), 'an unqualified beta() with no import is not linked to the beta in other.ts or lib/b.ts');
  } finally { f.cleanup(); }
});

test('Python: absolute and relative imports, packages, from-import of a submodule versus an attribute, unresolved stay external or missing', () => {
  const f = fixture({
    'pkg/__init__.py': 'from .core import run\nTHING = 1\ndef shown(): pass\n',
    'pkg/core.py': 'def run(): pass\n', 'pkg/util.py': 'def u(): pass\n',
    'pkg/sub/__init__.py': '', 'pkg/sub/leaf.py': 'from .. import util\nfrom ..core import run\nfrom . import missing\n',
    'app.py': 'import pkg\nimport pkg.util\nfrom pkg import util as ut, shown\nfrom pkg.sub import leaf\nimport requests\nfrom .nowhere import x\npkg.util.u()\nshown()\nut.u()\n',
    'src/lib/m.py': 'def f(): pass\n', 'main.py': 'from lib import m\nm.f()\n',
  });
  try {
    const app = Object.fromEntries(file(f, 'app.py').imports.map((i) => [`${i.kind}:${i.spec}`, [i.res, i.to]] as const));
    assert.deepEqual(app['import:pkg'], ['file', ['pkg/__init__.py']]);
    assert.deepEqual(app['import:pkg.util'], ['file', ['pkg/util.py']]);
    assert.deepEqual(app['from:pkg'], ['file', ['pkg/__init__.py', 'pkg/util.py']], 'util is a submodule (not defined in __init__), shown is an attribute');
    assert.deepEqual(app['from:pkg.sub'], ['file', ['pkg/sub/__init__.py', 'pkg/sub/leaf.py']]);
    assert.deepEqual(app['import:requests'], ['external', []]);
    assert.deepEqual(app['from:.nowhere'], ['missing', []]);
    const leaf = Object.fromEntries(file(f, 'pkg/sub/leaf.py').imports.map((i) => [`${i.spec}`, [i.res, i.to]] as const));
    assert.deepEqual(leaf['..'], ['file', ['pkg/__init__.py', 'pkg/util.py']]);
    assert.deepEqual(leaf['..core'], ['file', ['pkg/core.py']]);
    assert.deepEqual(leaf['.'], ['file', ['pkg/sub/__init__.py']], 'missing is neither defined in the package nor a submodule file');
    const calls = Object.fromEntries(file(f, 'app.py').calls.map((c) => [`${c.qual ? `${c.qual}.` : ''}${c.name}`, c.to ?? null] as const));
    assert.equal(calls['pkg.util.u'], 'pkg/util.py#u');
    assert.equal(calls['shown'], 'pkg/__init__.py#shown');
    assert.equal(calls['ut.u'], 'pkg/util.py#u');
    assert.deepEqual(file(f, 'main.py').imports[0]!.to, ['src/lib/m.py'], 'src/ is searched as a source root');
    assert.equal(file(f, 'main.py').calls[0]!.to, 'src/lib/m.py#f');
    // a name that the package re-exports from a submodule is followed
    f.write('use.py', 'from pkg import run\nrun()\n');
    assert.equal(file(f, 'use.py').calls[0]!.to, 'pkg/core.py#run');
  } finally { f.cleanup(); }
});

// ---- coverage and file handling ---------------------------------------------------------------------------------------------------

test('not indexed: every other source language present is reported with its file count, never an empty graph; data files are not source', () => {
  const f = fixture({
    'a.ts': '', 'b.py': '', 'svc/main.go': 'package main\n', 'svc/util.go': '', 'lib/x.rs': '', 'Main.java': '', 'ui/App.vue': '', 'types.pyi': '', 'data.json': '{}', 'README.md': '#', 'run.sh': '',
  });
  try {
    const c = f.index().coverage;
    assert.deepEqual(c.indexed, [{ language: 'TypeScript/JavaScript', files: 1 }, { language: 'Python', files: 1 }]);
    assert.deepEqual(c.notIndexed.map((x) => [x.language, x.files]), [['Go', 2], ['Java', 1], ['Python stubs', 1], ['Rust', 1], ['Shell', 1], ['Vue', 1]]);
    assert.deepEqual(c.notIndexed[0]!.extensions, ['.go']);
  } finally { f.cleanup(); }
});

test('skipped: dependency and build directories, minified files, binary files, files over the size cap; each is counted and reported', () => {
  const f = fixture({
    'src/ok.ts': 'export const ok = 1;\n', 'node_modules/p/i.js': 'x', 'dist/o.js': 'x', 'build/b.js': 'x', 'vendor/v.py': 'x', '.arcfactory/lens/x.ts': 'x', '.git/hook.js': 'x',
    'src/app.min.js': 'var a=1;', 'src/big.ts': `export const big = "${'x'.repeat(2000)}";\n`,
  });
  try {
    f.write('src/blob.ts', Buffer.from([0x65, 0, 0x66]));
    f.write('src/utf16.py', Buffer.from('print(1)\n', 'utf16le'));
    const { index } = buildIndex(f.root, { maxFileBytes: 1000 });
    assert.deepEqual(index.files.map((x) => x.path), ['src/ok.ts']);
    const s = index.coverage.skipped;
    assert.deepEqual([s.oversize.count, s.binary.count, s.generated.count], [1, 2, 1]);
    assert.deepEqual(s.oversize.paths, ['src/big.ts']);
    assert.deepEqual(s.binary.paths, ['src/blob.ts', 'src/utf16.py']);
    assert.deepEqual(s.dirs, ['.arcfactory', '.git', 'build', 'dist', 'node_modules', 'vendor']);
    assert.equal(index.limits.maxFileBytes, 1000, 'the cap is recorded in the index');
  } finally { f.cleanup(); }
});

test('a file exactly at the cap is indexed; one byte over is not', () => {
  const f = fixture({ 'at.ts': 'a'.repeat(100), 'over.ts': 'a'.repeat(101) });
  try {
    const { index } = buildIndex(f.root, { maxFileBytes: 100 });
    assert.deepEqual(index.files.map((x) => x.path), ['at.ts']);
    assert.deepEqual(index.coverage.skipped.oversize.paths, ['over.ts']);
  } finally { f.cleanup(); }
});

test('symbolic links are never followed or indexed, whether they point inside, outside, to a file or to a directory', (t) => {
  const outside = fixture({ 'secret.ts': 'export const leaked = 1;\n', 'dir/deep.ts': 'export const deep = 1;\n' });
  const f = fixture({ 'real.ts': 'export const real = 1;\n' });
  try {
    try {
      symlinkSync(join(outside.root, 'secret.ts'), join(f.root, 'link.ts'));
      symlinkSync(outside.root, join(f.root, 'linkdir'), 'dir');
      symlinkSync(join(f.root, 'real.ts'), join(f.root, 'inside.ts'));
    } catch (e) {
      if (process.platform === 'win32') { t.skip(`creating symbolic links needs a privilege this account lacks (${(e as NodeJS.ErrnoException).code})`); return; }
      throw e;
    }
    const { index } = buildIndex(f.root);
    assert.deepEqual(index.files.map((x) => x.path), ['real.ts']);
    assert.equal(index.coverage.skipped.symlinks, 3);
    assert.ok(!serializeIndex(index).includes('leaked'), 'nothing from outside the repo is read');
  } finally { f.cleanup(); outside.cleanup(); }
});

test('an unreadable file is counted and reported, not fatal', (t) => {
  if (process.platform === 'win32') { t.skip('POSIX permission bits do not apply on Windows'); return; }
  const f = fixture({ 'ok.ts': 'export const ok = 1;\n', 'locked.ts': 'export const locked = 1;\n' });
  try {
    chmodSync(join(f.root, 'locked.ts'), 0o000);
    let readable = true;
    try { buildIndex(f.root); readable = buildIndex(f.root).index.files.some((x) => x.path === 'locked.ts'); } catch { readable = false; }
    if (readable) { t.skip('this account can read a mode-000 file (running as root), so the case cannot be produced here'); return; }
    const { index } = buildIndex(f.root);
    assert.deepEqual(index.files.map((x) => x.path), ['ok.ts']);
    assert.deepEqual(index.coverage.skipped.unreadable.paths, ['locked.ts']);
  } finally { try { chmodSync(join(f.root, 'locked.ts'), 0o644); } catch { /* gone */ } f.cleanup(); }
});

test('the walk cap is reported as truncation, and every count is then a lower bound', () => {
  const f = fixture({ 'a.ts': '', 'b.ts': '', 'c.ts': '' });
  try {
    const { index } = buildIndex(f.root, { maxVisited: 2 });
    assert.equal(index.coverage.skipped.truncated, true);
    assert.equal(index.files.length, 2);
    mkdirSync(join(f.root, 'x'));
    writeFileSync(join(f.root, 'x', 'd.ts'), '');
    assert.equal(buildIndex(f.root, { maxDepth: 0 }).index.coverage.skipped.truncated, true);
  } finally { f.cleanup(); }
});

test('the per-file hash is the hash of the normalised text, so it can be checked by hand', () => {
  const f = fixture({ 'a.ts': 'export const a = 1;\r\n' });
  try {
    assert.equal(file(f, 'a.ts').hash, sha256('export const a = 1;\n'));
  } finally { f.cleanup(); }
});

test('a damaged index is detected by its own hash', () => {
  const f = fixture(TS_PROJECT);
  try {
    const i = f.index();
    assert.equal(indexIsIntact(i), true);
    assert.equal(indexIsIntact({ ...i, files: i.files.slice(1) }), false);
  } finally { f.cleanup(); }
});
