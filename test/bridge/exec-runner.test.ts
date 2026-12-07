import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execRunner, invokeRole, validateInvocation } from '../../src/bridge/index.ts';
import type { Invocation } from '../../src/bridge/index.ts';
import { invocation } from './fixtures.ts';

const PINNED = 'arcstack-1.4.0';
let dir: string;
before(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-exec-'))); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function script(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
}

function inv(): Invocation {
  const r = validateInvocation(invocation());
  if (!r.ok) throw new Error('fixture');
  return r.value;
}

const ECHO = `
let s = ''; process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const i = JSON.parse(s);
  process.stdout.write(JSON.stringify({
    schemaVersion: 1, invocationId: i.invocationId, arcstackVersion: i.pinnedArcstackVersion,
    role: i.role, stage: i.stage, inputRevision: i.inputRevision, status: 'ok',
    artifacts: [], candidateHead: 'a'.repeat(40), contextId: 'child-ctx',
  }) + '\\n');
});`;

test('sends the invocation on stdin and reads one JSON result from stdout', async () => {
  const runner = execRunner(process.execPath, [script('echo.mjs', ECHO)], { cwd: dir, timeoutMs: 10_000 });
  const out = await invokeRole(runner, inv(), { pinnedVersion: PINNED });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.result.contextId, 'child-ctx');
  assert.equal(out.ok && out.result.invocationId, 'inv-1');
});

test('runs in the given cwd with the given env, without a shell', async () => {
  const s = script('probe.mjs', `
    process.stdin.resume(); process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({ cwd: process.cwd(), flag: process.env.BRIDGE_FLAG, arg: process.argv[2] }));
    });`);
  const weird = 'a b;echo pwned';
  const runner = execRunner(process.execPath, [s, weird], { cwd: dir, timeoutMs: 10_000, env: { BRIDGE_FLAG: 'on' } });
  const raw = await runner.run(inv());
  assert.deepEqual(raw, { cwd: dir, flag: 'on', arg: weird });
});

test('a nonzero exit rejects and carries stderr; invokeRole blocks as runner_error', async () => {
  const s = script('fail.mjs', `process.stderr.write('kaboom'); process.exit(3);`);
  const runner = execRunner(process.execPath, [s], { cwd: dir, timeoutMs: 10_000 });
  await assert.rejects(runner.run(inv()), /exit code 3.*kaboom/s);
  const out = await invokeRole(runner, inv(), { pinnedVersion: PINNED });
  assert.equal(!out.ok && out.blocked.kind, 'runner_error');
});

test('stdout that is not a single JSON document rejects', async () => {
  for (const body of [
    `process.stdout.write('All done, nice work!');`,
    `process.stdout.write('{"a":1}\\n{"b":2}');`,
    `process.stdout.write('');`,
  ]) {
    const runner = execRunner(process.execPath, [script('prose.mjs', body)], { cwd: dir, timeoutMs: 10_000 });
    await assert.rejects(runner.run(inv()), /JSON/);
  }
});

test('a missing executable rejects', async () => {
  const runner = execRunner('definitely-not-a-real-binary-xyz', [], { cwd: dir, timeoutMs: 10_000 });
  await assert.rejects(runner.run(inv()));
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('a hung child is killed on timeout and the role is blocked as timeout', async () => {
  const pidFile = join(dir, 'hang.pid');
  const s = script('hang.mjs', `
    require('node:fs').writeFileSync(process.argv[2], String(process.pid));
    process.stdin.resume(); setInterval(() => {}, 1000);`.replace("require('node:fs')", "process.getBuiltinModule('node:fs')"));
  const runner = execRunner(process.execPath, [s, pidFile], { cwd: dir, timeoutMs: 600 });
  const t0 = Date.now();
  const out = await invokeRole(runner, inv(), { pinnedVersion: PINNED });
  assert.equal(!out.ok && out.blocked.kind, 'timeout');
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(existsSync(pidFile));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(pid), false);
});

test('on Windows a .cmd runner with a cmd.exe metacharacter in its args is refused before spawning', async () => {
  const runner = execRunner('npm', ['run', 'x & calc'], {
    cwd: dir, env: { PATH: 'C:\\bin' }, spawn: { platform: 'win32', exists: (p) => p === 'C:\\bin\\npm.cmd' },
  });
  await assert.rejects(() => runner.run(inv()), /argument 2 contains a character cmd\.exe would interpret/);
});

test('the child gets no git transport by default (GIT_ALLOW_PROTOCOL), and opts.env can loosen it on purpose', async () => {
  const s = script('gitenv.mjs', `
    process.stdin.resume(); process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({ allow: process.env.GIT_ALLOW_PROTOCOL ?? null }));
    });`);
  assert.deepEqual(await execRunner(process.execPath, [s], { cwd: dir, timeoutMs: 10_000 }).run(inv()), { allow: 'none' });
  assert.deepEqual(await execRunner(process.execPath, [s], { cwd: dir, timeoutMs: 10_000, env: { GIT_ALLOW_PROTOCOL: 'file' } }).run(inv()), { allow: 'file' });
});

test('aborting the signal kills the child process and rejects as a timeout; an already aborted signal never starts it', async () => {
  const pidFile = join(dir, 'abort.pid');
  const runner = execRunner(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`], { cwd: dir });
  const ac = new AbortController();
  const pending = runner.run(inv(), { signal: ac.signal });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  ac.abort();
  await assert.rejects(pending, /stopped|gave up/);
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), 'the child is gone');
  await assert.rejects(runner.run(inv(), { signal: ac.signal }), /not started/);
});
