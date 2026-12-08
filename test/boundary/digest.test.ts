import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runnerDigest } from '../../src/boundary/digest.ts';
import { rmRetry } from '../rm-retry.ts';

// The digest binds a boundary receipt to ONE runner configuration. Anything that changes what would run must change it.

function scratch(): { dir: string; done(): void } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-bdigest-')));
  return { dir, done: () => rmRetry(dir) };
}

test('the digest is a stable sha-256 of the configuration, and the same configuration gives the same digest', () => {
  const s = scratch();
  try {
    const exe = join(s.dir, 'runner.exe');
    writeFileSync(exe, 'bytes one');
    const cfg = { command: exe, args: ['--serve'], timeoutMs: 1000 };
    const a = runnerDigest(cfg, 'linux', { cwd: s.dir });
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(runnerDigest({ ...cfg, args: [...cfg.args] }, 'linux', { cwd: s.dir }), a);
  } finally { s.done(); }
});

test('changing the command, an argument, the timeout or the platform changes the digest', () => {
  const s = scratch();
  try {
    const exe = join(s.dir, 'runner.exe');
    const other = join(s.dir, 'other.exe');
    writeFileSync(exe, 'same bytes');
    writeFileSync(other, 'same bytes');
    const base = { command: exe, args: ['--serve'], timeoutMs: 1000 };
    const d = (r: { command: string; args: string[]; timeoutMs?: number } | undefined, platform = 'linux') => runnerDigest(r, platform, { cwd: s.dir });
    const all = new Set([
      d(base), d({ ...base, command: other }), d({ ...base, args: ['--serve', '--x'] }), d({ ...base, args: ['--other'] }),
      d({ ...base, timeoutMs: 2000 }), d({ command: base.command, args: base.args }), d(base, 'win32'), d(undefined),
    ]);
    assert.equal(all.size, 8, 'every variation is a different digest');
  } finally { s.done(); }
});

test('changing the bytes of the executable file changes the digest although command and args are unchanged', () => {
  const s = scratch();
  try {
    const exe = join(s.dir, 'runner.exe');
    writeFileSync(exe, 'version one');
    const cfg = { command: exe, args: [] as string[] };
    const before = runnerDigest(cfg, 'linux', { cwd: s.dir });
    writeFileSync(exe, 'version two');
    assert.notEqual(runnerDigest(cfg, 'linux', { cwd: s.dir }), before);
  } finally { s.done(); }
});

test('a bare command is resolved through PATH and its resolved file is what the digest covers', () => {
  const s = scratch();
  try {
    writeFileSync(join(s.dir, 'bare-runner.exe'), 'one');
    const env = { PATH: s.dir, Path: s.dir };
    const cfg = { command: 'bare-runner.exe', args: [] as string[] };
    const before = runnerDigest(cfg, 'linux', { cwd: tmpdir(), env });
    writeFileSync(join(s.dir, 'bare-runner.exe'), 'two');
    assert.notEqual(runnerDigest(cfg, 'linux', { cwd: tmpdir(), env }), before);
    assert.notEqual(runnerDigest(cfg, 'linux', { cwd: tmpdir(), env: { PATH: '', Path: '' } }), runnerDigest(cfg, 'linux', { cwd: tmpdir(), env }), 'an unresolvable command is not the same configuration');
  } finally { s.done(); }
});

test('a script named in the arguments is part of the configuration: editing it changes the digest (a relative path is read from cwd)', () => {
  const s = scratch();
  try {
    writeFileSync(join(s.dir, 'role.mjs'), 'export default 1;\n');
    const cfg = { command: process.execPath, args: ['role.mjs', '--flag'] };
    const before = runnerDigest(cfg, 'linux', { cwd: s.dir });
    writeFileSync(join(s.dir, 'role.mjs'), 'export default 2;\n');
    assert.notEqual(runnerDigest(cfg, 'linux', { cwd: s.dir }), before);
  } finally { s.done(); }
});
