import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { resolveExecutable, runCommand } from '../../src/rooms/exec.ts';
import { rmRetry } from '../rm-retry.ts';

const win = process.platform === 'win32';
const node = process.execPath;

test('runCommand runs an absolute executable with a trusted working directory, passes stdin bytes through and reports the exit code', async () => {
  const r = await runCommand(node, ['-e', "process.stdin.on('data',d=>process.stdout.write(d)).on('end',()=>{process.stderr.write(process.cwd());process.exit(7)})"], { input: Buffer.from('a\r\nb\0c'), binary: true });
  assert.equal(r.code, 7);
  assert.ok(r.stdoutBytes!.equals(Buffer.from('a\r\nb\0c')));
  assert.notEqual(r.stderr, process.cwd(), 'the child does not run in the caller\'s working directory');
});

test('runCommand never throws: a missing program, a timeout and an output flood become results', async () => {
  const missing = await runCommand(join(tmpdir(), 'no-such-program-arcf'), []);
  assert.equal(missing.code, null);
  assert.match(missing.stderr, /not found on trusted PATH/);
  const slow = await runCommand(node, ['-e', 'setTimeout(()=>{},60000)'], { timeoutMs: 300 });
  assert.deepEqual([slow.code, slow.timedOut], [null, true]);
  const flood = await runCommand(node, ['-e', "process.stdout.write('x'.repeat(100000))"], { maxOutputBytes: 1000 });
  assert.equal(flood.code, null);
  const floodErr = await runCommand(node, ['-e', "process.stderr.write('x'.repeat(100000))"], { maxOutputBytes: 1000 });
  assert.equal(floodErr.code, null);
});

test('resolveExecutable ignores relative and empty PATH entries and never searches the working directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'arcf-exec-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const name = win ? 'fakeprog.exe' : 'fakeprog';
    writeFileSync(join(bin, name), 'x');
    if (!win) chmodSync(join(bin, name), 0o755);
    const base = { platform: process.platform, untrustedDirs: [] as string[] };
    assert.equal(resolveExecutable('fakeprog', { ...base, env: { PATH: ['', '.', 'bin', 'relative/bin', bin].join(delimiter), Path: ['', '.', 'bin', 'relative/bin', bin].join(delimiter) } }), join(bin, name));
    assert.equal(resolveExecutable('fakeprog', { ...base, env: { PATH: ['', '.', 'bin'].join(delimiter), Path: ['', '.', 'bin'].join(delimiter) } }), null);
    assert.equal(resolveExecutable(join('bin', 'fakeprog'), { ...base, env: { PATH: bin, Path: bin } }), null, 'a relative path is never resolved');
    // A trusted PATH entry inside an untrusted directory (the target repository) is skipped.
    assert.equal(resolveExecutable('fakeprog', { ...base, env: { PATH: bin, Path: bin }, untrustedDirs: [root] }), null);
    assert.equal(resolveExecutable(join(bin, name), { ...base, env: {}, untrustedDirs: [root] }), null);
    assert.equal(resolveExecutable(join(bin, name), { ...base, env: {} }), join(bin, name));
  } finally {
    rmRetry(root);
  }
});

test('on Windows rules, only .exe and .com programs are started (no shell, so .cmd and .bat shims are refused)', { skip: win ? false : 'the extension rules are exercised through real files on win32 only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'arcf-exec-'));
  try {
    writeFileSync(join(root, 'shim.cmd'), '@echo off');
    writeFileSync(join(root, 'real.exe'), 'x');
    const env = { PATH: root, Path: root, PATHEXT: '.CMD;.EXE' };
    assert.equal(resolveExecutable('shim', { platform: 'win32', env, untrustedDirs: [] }), null);
    assert.equal(resolveExecutable('real', { platform: 'win32', env, untrustedDirs: [] }), join(root, 'real.exe'));
  } finally {
    rmRetry(root);
  }
});
