// The two line scanners, on text alone. Each case names a behaviour (and, where it matters, a limit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanTs, tokenize } from '../../src/lens/scan-ts.ts';
import { logicalLines, scanPy } from '../../src/lens/scan-py.ts';

const names = (r: { symbols: Array<{ name: string }> }): string[] => r.symbols.map((s) => s.name);

test('TS: import forms, with bindings and type-only marked', () => {
  const r = scanTs([
    "import def, { a as b, type C } from './x.ts';",
    "import type { T } from './t';",
    "import * as ns from './ns';",
    "import './side';",
    "import fs = require('fs');",
  ].join('\n'));
  assert.deepEqual(r.imports.map((i) => [i.spec, i.kind, i.typeOnly === true]), [['./x.ts', 'import', false], ['./t', 'import', true], ['./ns', 'import', false], ['./side', 'import', false], ['fs', 'require', false]]);
  assert.deepEqual(r.imports[0]!.bindings, [{ local: 'def', imported: 'default' }, { local: 'b', imported: 'a' }, { local: 'C', imported: 'C' }]);
  assert.deepEqual(r.imports[2]!.bindings, [{ local: 'ns', imported: '*' }]);
});

test('TS: re-exports, CommonJS require and dynamic import with a literal; a computed one is counted, not resolved', () => {
  const r = scanTs([
    "export * from './all';", "export * as sub from './sub';", "export { q, r as s } from './re';",
    "const cjs = require('./cjs');", "const { p1, p2: p3 } = require('./cjs2');",
    "async function f(n) { await import('./lazy'); await import(n); require(n); }",
  ].join('\n'));
  assert.deepEqual(r.imports.map((i) => [i.spec, i.kind]), [['./all', 'export-all'], ['./sub', 'export-from'], ['./re', 'export-from'], ['./cjs', 'require'], ['./cjs2', 'require'], ['./lazy', 'dynamic']]);
  assert.deepEqual(r.imports[2]!.reexports, [{ imported: 'q', exported: 'q' }, { imported: 'r', exported: 's' }]);
  assert.deepEqual(r.imports[4]!.bindings, [{ local: 'p1', imported: 'p1' }, { local: 'p3', imported: 'p2' }]);
  assert.equal(r.dynamicUnresolved, 2);
  assert.ok(!names(r).includes('cjs'), 'a require() binding is an import, not a definition');
});

test('TS: top-level symbols of each kind, with export flags; members and locals are not symbols', () => {
  const r = scanTs([
    'export function f1() {}', 'export async function* gen() {}', 'function local() { function inner() {} }', 'export class K { member() {} }',
    'export interface I { a: number }', 'export type A<T> = T | null;', 'export enum E { X }', 'export const k = 1, m: Map<string, number> = new Map();',
    'abstract class Ab {}', 'let counter = 0', 'export declare function dec(): void;',
  ].join('\n'));
  assert.deepEqual(r.symbols.map((s) => [s.name, s.kind, s.exported]), [
    ['f1', 'function', true], ['gen', 'function', true], ['local', 'function', false], ['K', 'class', true], ['I', 'interface', true], ['A', 'type', true], ['E', 'enum', true],
    ['k', 'const', true], ['m', 'const', true], ['Ab', 'class', false], ['counter', 'const', false], ['dec', 'function', true],
  ]);
});

test('TS: export lists and default exports mark symbols and record the export name', () => {
  const r = scanTs(['export { local1, local2 as alias };', 'function local1() {}', 'const local2 = 1;', 'export default function main() {}'].join('\n'));
  assert.deepEqual(r.exports, [{ name: 'local1', local: 'local1' }, { name: 'alias', local: 'local2' }, { name: 'default', local: 'main' }]);
  assert.equal(r.symbols.find((s) => s.name === 'local2')!.exported, true);
  const anon = scanTs('export default () => 1;\n');
  assert.deepEqual(anon.symbols.map((s) => [s.name, s.kind]), [['default', 'function']]);
});

test('TS: overloads are one definition', () => {
  const r = scanTs('function o(a: string): void;\nfunction o(a: number): void;\nfunction o(a: any) {}\n');
  assert.deepEqual(names(r), ['o']);
});

test('TS: calls are kept only when a local symbol, an import binding or a namespace binding could be the target; declarations and members are not calls', () => {
  const r = scanTs([
    "import { used } from './u'; import * as ns from './n';",
    'export function f() { used(); ns.go(); other(); obj.used(); }',
    'class A { used() { return 1; } static f() { used(); } }',
    'function used2() {} used2();',
  ].join('\n'));
  const calls = r.calls.map((c) => `${c.qual ? `${c.qual}.` : ''}${c.name}`).sort();
  assert.deepEqual(calls, ['ns.go', 'used', 'used2']);
  assert.ok(!r.calls.some((c) => c.name === 'other'), 'an unknown name is not recorded');
  assert.equal(r.calls.find((c) => c.name === 'used')!.lines.length, 2, 'the member declaration "used() {" is not a call; the two real calls are');
});

test('TS: comments, strings, template literals and regular expressions do not produce imports, symbols or calls', () => {
  const r = scanTs([
    "// import { ghost } from './ghost';", "/* export function hidden() {} */", "const s = \"import './str'\";",
    "const t = `import './tpl' ${ real() } function nope() {}`;", 'const re = /import .* from \'x\'/g; const d = 4 / 2;', 'function real() {}',
  ].join('\n'));
  assert.deepEqual(r.imports, []);
  assert.deepEqual(names(r), ['s', 't', 're', 'd', 'real']);
});

test('TS: line numbers survive multi-line comments and templates; CRLF and a BOM do not matter to the caller (they are folded before scanning)', () => {
  const r = scanTs('/* a\nb */\nconst x = `\n\n`;\nexport function late() {}\n');
  assert.equal(r.symbols.find((s) => s.name === 'late')!.line, 6);
  assert.deepEqual(tokenize('a\n\nb').map((t) => t.line), [1, 3]);
});

test('TS: top-level destructured names are not recorded (a stated limit)', () => {
  const r = scanTs('export const { a, b } = obj;\nexport const [c] = arr;\n');
  assert.deepEqual(names(r), []);
});

test('TS: CommonJS exports', () => {
  const r = scanTs('exports.one = 1;\nmodule.exports.two = 2;\nmodule.exports = { three, four: other };\n');
  assert.deepEqual(r.exports.map((e) => e.name), ['one', 'two', 'three', 'four']);
});

test('Python: imports of each shape, relative levels, star and nested (indented) imports', () => {
  const r = scanPy(['import os, sys as system', 'import a.b.c', 'from . import sib', 'from .pkg import (x,', '   y as z)', 'from ..up.mod import *', 'def f():', '    import inner'].join('\n'));
  assert.deepEqual(r.imports.map((i) => [i.spec, i.kind, i.nested === true]), [
    ['os', 'import', false], ['sys', 'import', false], ['a.b.c', 'import', false], ['.', 'from', false], ['.pkg', 'from', false], ['..up.mod', 'from-star', false], ['inner', 'import', true],
  ]);
  assert.deepEqual(r.imports[4]!.bindings, [{ local: 'x', imported: 'x' }, { local: 'z', imported: 'y' }]);
  assert.deepEqual(r.imports[1]!.bindings, [{ local: 'system', imported: '*' }]);
});

test('Python: only unindented def and class are symbols; strings, docstrings and comments hide nothing and invent nothing', () => {
  const r = scanPy([
    '"""module doc', 'def not_real(): pass', '"""', 'def top(a, b=")"):', '    return a', 'async def atop(): pass', '# def commented(): pass', 'x = "class Fake: pass"',
    'class K(Base):', '    def method(self): pass', '', 'if True:', '    def conditional(): pass', '@deco(1)', 'def decorated(): pass', '_private = 1', 'def _hidden(): pass',
  ].join('\n'));
  assert.deepEqual(r.symbols.map((s) => [s.name, s.kind, s.exported]), [['top', 'function', true], ['atop', 'function', true], ['K', 'class', true], ['decorated', 'function', true], ['_hidden', 'function', false]]);
  assert.deepEqual(r.symbols.map((s) => s.line), [4, 6, 9, 15, 17]);
});

test('Python: calls through a module binding and through a local or imported name; dynamic imports are counted, never resolved', () => {
  const r = scanPy(['import pkg.mod', 'from lib import tool', 'def local(): pass', 'local(); tool(1); pkg.mod.run(); other(); self.x()', '__import__("x"); importlib.import_module("y")'].join('\n'));
  assert.deepEqual(r.calls.map((c) => `${c.qual ? `${c.qual}.` : ''}${c.name}`).sort(), ['local', 'pkg.mod.run', 'tool']);
  assert.equal(r.dynamicUnresolved, 2);
});

test('Python: line continuation, brackets and semicolons make one logical line', () => {
  const l = logicalLines('x = (1,\n     2)\nimport a; import b\nvalue = 1 + \\\n  2\n');
  assert.deepEqual(l.map((x) => [x.line, x.text]), [[1, 'x = (1,      2)'], [3, 'import a; import b'], [4, 'value = 1 +    2']]);
  const r = scanPy('import a; import b\n');
  assert.deepEqual(r.imports.map((i) => i.spec), ['a', 'b']);
});
