// Adapted from VeriFact (MIT, same author). See NOTICE.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewWarnings, screenDrafts, staticScreen, validateDrafts } from '../../src/judge/index.ts';
import type { HiddenTestDraft } from '../../src/judge/index.ts';
import { buildSuite } from '../../src/judge/index.ts';

const POSITIVE = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 1, 2), 3); };\n";
const draft = (id: string, over: Partial<HiddenTestDraft> = {}): HiddenTestDraft => ({ id, requirement: 'FR-1', filename: `${id}.test.js`, content: POSITIVE, ...over });
const t = (line: string, over: Partial<HiddenTestDraft> = {}): HiddenTestDraft => draft('t1', { content: `module.exports = async ({ call, get, exec, assert }) => {\n  ${line}\n};\n`, ...over });

describe('validateDrafts', () => {
  test('accepts well-formed drafts', () => {
    assert.equal(validateDrafts({ tests: [draft('t1'), draft('t2', { filename: 'sub/t2.test.cjs' })] }).length, 2);
  });

  const bad: Array<[string, unknown]> = [
    ['no tests', { tests: [] }],
    ['not an object', 'tests'],
    ['duplicate ids', { tests: [draft('t1'), draft('t1', { filename: 'other.js' })] }],
    ['duplicate filenames', { tests: [draft('t1'), draft('t2', { filename: 't1.test.js' })] }],
    ['traversal filename', { tests: [draft('t1', { filename: '../escape.js' })] }],
    ['absolute filename', { tests: [draft('t1', { filename: '/etc/x.js' })] }],
    ['backslash filename', { tests: [draft('t1', { filename: 'a\\b.js' })] }],
    ['hidden dotfile', { tests: [draft('t1', { filename: '.evil.js' })] }],
    ['non-JavaScript filename', { tests: [draft('t1', { filename: 't1.test.py' })] }],
    ['legacy command field', { tests: [{ ...draft('t1'), command: ['node', '{test}'] }] }],
    ['empty content', { tests: [draft('t1', { content: '   ' })] }],
    ['a requirement that is not an arcFactory requirement id', { tests: [draft('t1', { requirement: 'adds two numbers' })] }],
    ['an empty requirement', { tests: [draft('t1', { requirement: '' })] }],
    ['bad id', { tests: [draft('../x')] }],
    ['unknown field', { tests: [{ ...draft('t1'), runAsRoot: true }] }],
    ['huge content', { tests: [draft('t1', { content: 'x'.repeat(300 * 1024) })] }],
    ['direct require of /workspace', { tests: [draft('t1', { content: "const add = require('/workspace/src/add.js');\nmodule.exports = async ({ assert }) => assert.ok(add);" })] }],
    ['direct import of /workspace', { tests: [draft('t1', { content: "module.exports = async ({ assert }) => { const m = await import('/workspace/src/add.mjs'); assert.ok(m); };" })] }],
    ['relative require escaping to workspace', { tests: [draft('t1', { content: "const x = require(\"../../workspace/src/add.js\");\nmodule.exports = async ({ assert }) => assert.ok(x);" })] }],
  ];
  for (const [name, input] of bad) test(`rejects ${name}`, () => { assert.throws(() => validateDrafts(input), /draft/i); });
});

describe('the static screen (network, process spawn, file-system escape, maker-visible secrets)', () => {
  const codes = (src: string) => staticScreen(src).map((f) => f.code);
  test('a plain hidden test is clean', () => { assert.deepEqual(codes(POSITIVE), []); });

  const cases: Array<[string, string, string]> = [
    ['network', "const http = require('http'); module.exports = async () => {};", 'network'],
    ['network (node: prefix)', "import net from 'node:net';", 'network'],
    ['network (fetch)', "module.exports = async () => { await fetch('http://example.test'); };", 'network'],
    ['network (WebSocket)', "new WebSocket('ws://x');", 'network'],
    ['process spawn', "const cp = require('child_process'); cp.execSync('id');", 'process_spawn'],
    ['process spawn (worker_threads)', "require('worker_threads');", 'process_spawn'],
    ['process spawn (eval)', "eval('1');", 'process_spawn'],
    ['process spawn (new Function)', "new Function('return 1')();", 'process_spawn'],
    ['process spawn (dynamic import of a variable)', 'import(name);', 'process_spawn'],
    ['fs escape (fs)', "const fs = require('fs'); fs.readFileSync('/x');", 'fs_escape'],
    ['fs escape (fs/promises)', "import { readFile } from 'node:fs/promises';", 'fs_escape'],
    ['fs escape (dotdot)', "const p = '../../etc/passwd';", 'fs_escape'],
    ['fs escape (system path)', "const p = '/etc/shadow';", 'fs_escape'],
    ['fs escape (drive path)', "const p = 'C:\\\\Windows';", 'fs_escape'],
    ['maker secrets (process.env)', 'const k = process.env.API_KEY;', 'maker_secrets'],
    ['maker secrets (.env)', "const f = '.env';", 'maker_secrets'],
    ['maker secrets (.ssh)', "const f = '/.ssh/id_rsa';", 'maker_secrets'],
  ];
  for (const [name, src, code] of cases) test(`flags ${name}`, () => { assert.ok(codes(src).includes(code as never), `${name}: ${JSON.stringify(codes(src))}`); });

  test('a module name that is only in a comment does not trigger the screen', () => {
    assert.deepEqual(codes("// we do not require('fs') here\n/* fetch('x') */\n" + POSITIVE), []);
  });

  test('screenDrafts rejects each flagged draft with a reason and keeps the clean ones', () => {
    const r = screenDrafts({ tests: [draft('ok'), draft('net', { content: "const http = require('http');\n" + POSITIVE }), draft('env', { content: 'const k = process.env.X;\n' + POSITIVE })] });
    assert.deepEqual(r.drafts.map((d) => d.id), ['ok']);
    assert.deepEqual(r.rejected.map((x) => x.id).sort(), ['env', 'net']);
  });

  test('a draft that embeds a credential-shaped secret is refused (it would sit in the suite and be approved)', () => {
    const r = screenDrafts({ tests: [draft('ok'), draft('leak', { content: `const k = 'AKIAIOSFODNN7EXAMPLE';\n${POSITIVE}` })] });
    assert.deepEqual(r.drafts.map((d) => d.id), ['ok']);
    assert.equal(r.rejected.length, 1);
  });
});

describe('weak and exit-code-only hidden tests', () => {
  test('validateDrafts refuses a test that only checks an exec exit code', () => {
    for (const line of [
      "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0);",
      "const { code } = await exec(['node', 'cli.js']); assert.ok(code === 0);",
      "assert.equal((await exec(['node', 'cli.js'])).code, 0);",
      "await call('src/setup.js'); const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0, 'exit');",
    ]) assert.throws(() => validateDrafts({ tests: [t(line)] }), /draft.*exit code/i, line);
  });

  test('a message does not turn an exit-code check into evidence', () => {
    for (const line of [
      "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0, r.stderr);",
      "const { code: c, stderr } = await exec(['node', 'cli.js']); assert.equal(c, 0, stderr);",
    ]) assert.throws(() => validateDrafts({ tests: [t(line)] }), /exit code/i, line);
  });

  test('a field merely named code or status is not an exec exit code, and output assertions are accepted', () => {
    for (const line of [
      "const r = await exec(['node', 'cli.js']); const body = JSON.parse(r.stdout); assert.strictEqual(body.status, 'ok');",
      "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '0');",
      "const r = await exec(['node', 'cli.js']); assert.notStrictEqual(r.stdout, '');",
      "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout.trim(), '5');",
    ]) assert.equal(validateDrafts({ tests: [t(line)] }).length, 1, line);
  });

  test('a draft that only expects empty output is refused (expecting nothing is the same as expecting an exit code)', () => {
    for (const line of [
      "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout, '');",
      "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '', r.stderr);",
    ]) assert.throws(() => validateDrafts({ tests: [t(line)] }), /empty output/i, line);
  });

  test('a suite with no positive assertion is refused, and a positive test beside it makes it usable', () => {
    for (const line of [
      "await assert.rejects(call('src/add.js', null, 'x'));",
      "assert.notStrictEqual(await call('src/add.js', null, 1, 2), 4);",
    ]) {
      assert.throws(() => validateDrafts({ tests: [t(line)] }), /positive/i, line);
      assert.deepEqual(validateDrafts({ tests: [t(line), draft('pos', { requirement: 'FR-2' })] }).map((d) => d.id), ['t1', 'pos']);
    }
  });

  test('one requirement per test: a command result and a call result in one test are refused', () => {
    const line = "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.strictEqual(await call('src/add.js', null, 1, 2), 3);";
    const r = screenDrafts({ tests: [t(line), draft('pos')] });
    assert.deepEqual(r.drafts.map((d) => d.id), ['pos']);
    assert.match(r.rejected[0]!.reason, /one requirement per test/i);
  });

  test('setup that is not asserted is not a second requirement', () => {
    assert.deepEqual(screenDrafts({ tests: [t("await call('src/add.js', null, 0, 0); const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '5\\n');")] }).rejected, []);
  });

  test('reviewWarnings names every test that checks an exit code, for the owner who reviews', () => {
    const w = reviewWarnings([t("const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.match(r.stdout, /5/);"), draft('t2')]);
    assert.equal(w.length, 1);
    assert.match(w[0]!, /^t1: .*exit code/i);
  });

  test('buildSuite refuses a suite whose test only checks an exit code (nothing is stored in a lesser form)', () => {
    const built = buildSuite({ suiteId: 'x', regression: true, tests: [t("const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0);")] });
    assert.equal(built.ok, false);
  });
});
