import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSpawn } from '../../src/checks/index.ts';

const BIN = 'C:\\Program Files\\nodejs';
const files = new Set([`${BIN}\\npm.cmd`, `${BIN}\\node.exe`, `${BIN}\\tool.bat`, 'C:\\proj\\scripts\\run.cmd']);
const win = (extra: object = {}) => ({
  platform: 'win32', env: { Path: `C:\\other;${BIN}`, ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  exists: (p: string) => files.has(p), cwd: 'C:\\proj', ...extra,
});

function plan(command: string, args: string[], ctx: object = win()) {
  const r = resolveSpawn(command, args, ctx as Parameters<typeof resolveSpawn>[2]);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.ok ? r.value : (undefined as never);
}

test('POSIX spawns command and args untouched', () => {
  const p = plan('npm', ['test', 'a & b'], { platform: 'linux', env: { PATH: '/usr/bin' } });
  assert.deepEqual(p, { command: 'npm', args: ['test', 'a & b'] });
});

test('Windows: npm resolves to npm.cmd via PATH and runs through cmd.exe /d /s /c with every token quoted', () => {
  const p = plan('npm', ['run', 'test']);
  assert.equal(p.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(p.args, ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" "run" "test""']);
  assert.equal(p.windowsVerbatimArguments, true);
});

test('Windows: falls back to cmd.exe when ComSpec is absent; honours PATHEXT order and case-insensitive Path', () => {
  const p = plan('tool', [], win({ env: { PATH: BIN, PATHEXT: '.EXE;.BAT' } }));
  assert.equal(p.command, 'cmd.exe');
  assert.match(p.args[3]!, /tool\.bat/);
});

test('Windows: a relative path with a separator resolves against cwd', () => {
  const p = plan('scripts\\run.cmd', ['x']);
  assert.match(p.args[3]!, /^""C:\\proj\\scripts\\run\.cmd" "x""$/);
});

test('Windows: a non-.cmd executable is spawned directly, untouched', () => {
  const p = plan('node', ['-e', 'a & b "c"']);
  assert.deepEqual(p, { command: 'node', args: ['-e', 'a & b "c"'] });
});

test('Windows: a command found nowhere is passed through so spawn reports ENOENT', () => {
  assert.deepEqual(plan('nonesuch', ['a']), { command: 'nonesuch', args: ['a'] });
});

for (const bad of ['a & calc', 'a | b', 'a < b', 'a > b', 'a ^ b', '%PATH%', 'hi!', 'say "x"', 'a\nb', 'a\rb', 'dir\\', 'x\0y']) {
  test(`Windows: .cmd refuses argument ${JSON.stringify(bad)}`, () => {
    const r = resolveSpawn('npm', ['ok', bad], win() as Parameters<typeof resolveSpawn>[2]);
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.errors.join(' '), /argument 2/);
  });
}

test('Windows: a metacharacter in the command path itself is refused for .cmd shims', () => {
  const evil = 'C:\\x&y\\bad.cmd';
  const r = resolveSpawn(evil, [], win({ exists: (p: string) => p === evil }) as Parameters<typeof resolveSpawn>[2]);
  assert.equal(r.ok, false);
});

test('Windows: spaces, equals and parentheses stay inside one quoted token', () => {
  const p = plan('npm', ['a b', 'k=v', '(x)']);
  assert.match(p.args[3]!, /"a b" "k=v" "\(x\)"/);
});

test('POSIX and Windows .exe accept the very same arguments that .cmd refuses', () => {
  assert.equal(resolveSpawn('node', ['a & calc'], win() as Parameters<typeof resolveSpawn>[2]).ok, true);
});
