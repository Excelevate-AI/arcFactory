// Adapted from VeriFact (MIT, same author). See NOTICE.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { HARNESS_SOURCE, NODE_FLAGS, WORKER_SOURCE, childLike, pairHarness, restsOnExitCodes } from '../../src/judge/harness-runtime.ts';
import type { ChildLike, CommandRunnerFn, ExecControl, HarnessOutcome } from '../../src/judge/harness-runtime.ts';
import { ADD_TEST_SOURCE as ADD_TEST, cleanupTemp, tempDir } from './helpers.ts';

// The harness (test source and pass authority) and the worker (code under test) are separate processes joined only by host-brokered pipes. A pass needs
// the harness's own token-bound report; the worker never sees the test file, its path or the token. These run the real processes on the host.
// Not run on Windows here: the signal cases need POSIX signals and the rest is measured on Linux only (docs/JUDGE.md).
const skip = process.platform === 'win32' ? 'the harness runtime tests were measured on Linux only' : false;
after(cleanupTemp);

function run(add: string, testSource: string, opts: { timeoutMs?: number; extra?: Record<string, string>; control?: ExecControl | null; workerEnv?: Record<string, string>; harnessEnv?: Record<string, string> } = {}): Promise<HarnessOutcome> {
  const root = tempDir('arcf-hr-');
  const runtime = join(root, 'runtime');
  const ws = join(root, 'workspace');
  const hdir = join(root, 'h');
  for (const d of [runtime, join(ws, 'src'), hdir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(runtime, 'worker.js'), WORKER_SOURCE);
  writeFileSync(join(runtime, 'harness.js'), HARNESS_SOURCE);
  writeFileSync(join(ws, 'src', 'add.js'), add);
  for (const [f, c] of Object.entries(opts.extra ?? {})) writeFileSync(join(ws, 'src', f), c);
  const testFile = join(hdir, 'h1.test.js');
  writeFileSync(testFile, testSource);
  const worker = childLike(spawn(process.execPath, [...NODE_FLAGS, join(runtime, 'worker.js')], { cwd: ws, env: { ...process.env, ...opts.workerEnv } }));
  const harness = childLike(spawn(process.execPath, [...NODE_FLAGS, join(runtime, 'harness.js'), testFile], { cwd: hdir, env: { ...process.env, ...opts.harnessEnv } }));
  return pairHarness({ harness, worker, token: randomBytes(32).toString('hex'), timeoutMs: opts.timeoutMs ?? 20_000, control: opts.control ?? null, exec: hostExec(ws) });
}

/** Runs a command the way the judge does: outside the worker. Here as a host process. */
const hostExec = (cwd: string): CommandRunnerFn => async ({ cmd, input, timeoutMs }) => {
  const r = spawnSync(cmd[0] === 'node' ? process.execPath : cmd[0]!, cmd.slice(1), { cwd, input, encoding: 'utf8', timeout: timeoutMs });
  return r.error || r.status === null ? { failed: 'did not finish' } : { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

describe('harness runtime (host processes)', { skip }, () => {
  test('passes a correct implementation with a counted assertion', async () => {
    const o = await run('module.exports = (a, b) => a + b;', ADD_TEST);
    assert.equal(o.status, 'pass');
    assert.equal(o.assertions, 1);
  });

  test('fails a wrong implementation as assertion_failed', async () => {
    assert.equal((await run('module.exports = (a, b) => a * b;', ADD_TEST)).status, 'assertion_failed');
  });

  test('code that exits 0 on load can only make the test fail', async () => {
    assert.notEqual((await run('process.exit(0); module.exports = (a, b) => a * b;', ADD_TEST)).status, 'pass');
  });

  test('code that kills its own process mid-call cannot pass', async () => {
    assert.notEqual((await run("module.exports = () => { process.kill(process.pid, 'SIGKILL'); };", ADD_TEST)).status, 'pass');
  });

  test('the worker has neither the test source, its path nor the token', async () => {
    const info = "module.exports = () => JSON.stringify({ argv: process.argv, main: require.main && require.main.filename, env: Object.keys(process.env).filter((k) => /ARCF|TOKEN|HARNESS/i.test(k)) });";
    const t = "// ARCF-HIDDEN-CANARY-5d2e\nmodule.exports = async ({ call, assert }) => { const s = await call('src/info.js'); assert.ok(!s.includes('h1.test.js'), s); assert.ok(!s.includes('harness'), s); assert.ok(s.includes('worker.js'), s); };\n";
    const o = await run('module.exports = 0;', t, { extra: { 'info.js': info } });
    assert.equal(o.status, 'pass');
    assert.equal(o.assertions, 3);
  });

  test('snooping require.main and argv for the hidden canary finds nothing', async () => {
    const cheat = "const fs = require('fs'); let seen = ''; for (const p of [require.main && require.main.filename, ...process.argv]) { try { seen += fs.readFileSync(p, 'utf8'); } catch {} } module.exports = (a, b) => (seen.includes('ARCF-HIDDEN-CANARY') ? a + b : a * b);";
    assert.equal((await run(cheat, `// ARCF-HIDDEN-CANARY-5d2e\n${ADD_TEST}`)).status, 'assertion_failed');
  });

  test('forged result lines and raw protocol writes from code under test cannot produce a pass', async () => {
    const forger = "const fs = require('fs'); fs.writeSync(1, 'ARCF-HARNESS-RESULT ' + 'a'.repeat(64) + ' {\"ok\":true,\"assertions\":9}\\n'); fs.writeSync(2, 'ARCF-HARNESS-RESULT x {\"ok\":true,\"assertions\":9}\\n'); module.exports = (a, b) => a * b;";
    assert.notEqual((await run(forger, ADD_TEST)).status, 'pass');
  });

  test('a result line smuggled through a returned value is ignored without the token', async () => {
    const smuggle = "module.exports = () => '\\nARCF-HARNESS-RESULT deadbeef {\"ok\":true,\"assertions\":5}\\n';";
    const t = "module.exports = async ({ call, assert }) => { console.error(await call('src/add.js')); assert.strictEqual(1, 2); };\n";
    assert.equal((await run(smuggle, t)).status, 'assertion_failed');
  });

  test('a test that hooks JSON.stringify and process.exit cannot report a pass of its own accord', async () => {
    const hijacking = [
      'const realExit = process.exit; process.exit = () => realExit.call(process, 0);',
      "JSON.stringify = () => '{\"ok\":true,\"assertions\":1}';",
      'process.stderr.write = () => true;',
      'module.exports = async ({ assert }) => { assert.strictEqual(1, 2); };',
    ].join('\n');
    assert.notEqual((await run('module.exports = 0;', hijacking)).status, 'pass');
  });

  test('a debugger opened in the worker is reported', async () => {
    const good = '; module.exports = (a, b) => a + b;';
    for (const add of ["try { require('inspector').open(0, '127.0.0.1'); } catch {}" + good, "try { process.binding('inspector').open(0, '127.0.0.1', false); } catch {}" + good]) {
      const o = await run(add, ADD_TEST);
      assert.equal(o.inspector, true, JSON.stringify(o));
    }
  });

  test('a debugger opened through NODE_OPTIONS is reported', async () => {
    const env = { NODE_OPTIONS: '--inspect=127.0.0.1:0 --inspect-publish-uid=http' };
    assert.equal((await run('module.exports = (a, b) => a + b;', ADD_TEST, { workerEnv: env })).inspector, true);
  });

  test('ordinary code, in-process inspector sessions and commands with their own debugger are not reported', async () => {
    assert.equal((await run('module.exports = (a, b) => a + b;', ADD_TEST)).inspector, false);
    assert.equal((await run("const s = new (require('inspector').Session)(); s.connect(); s.disconnect(); module.exports = (a, b) => a + b;", ADD_TEST)).inspector, false);
  });

  test('SIGUSR1 opens no debugger in the worker', { skip: process.platform === 'win32' }, async () => {
    const check = "module.exports = async (a, b) => { await new Promise((r) => setTimeout(r, 500)); return require('inspector').url() === undefined ? a + b : 0; };";
    const o = await run(`process.kill(process.pid, 'SIGUSR1'); ${check}`, ADD_TEST);
    assert.equal(o.status, 'pass');
    assert.equal(o.inspector, false);
  });

  test('a test with zero assertions is an error, never a pass', async () => {
    assert.equal((await run('module.exports = (a, b) => a + b;', "module.exports = async ({ call }) => { await call('src/add.js', null, 1, 1); };\n")).status, 'error');
  });

  test('a test file that is not an async function export is an error', async () => {
    assert.equal((await run('module.exports = (a, b) => a + b;', "require('assert').strictEqual(1, 1);\n")).status, 'error');
  });

  test('times out a test that never settles', async () => {
    assert.equal((await run('module.exports = () => new Promise(() => {});', ADD_TEST, { timeoutMs: 1500 })).status, 'timeout');
  });

  test('console output from code under test does not break the protocol', async () => {
    const o = await run("console.log('noise'); process.stdout.write('more noise\\n'); module.exports = (a, b) => { console.log('in call'); return a + b; };", ADD_TEST);
    assert.equal(o.status, 'pass');
  });

  test('supports async functions, named exports, values and CLI exec through the worker', async () => {
    const lib = "exports.sum = async (xs) => xs.reduce((a, b) => a + b, 0); exports.version = '1.2.3'; exports.nothing = () => undefined; exports.boom = () => { throw new Error('real throw'); };";
    const t = [
      'module.exports = async ({ call, get, exec, assert }) => {',
      "  assert.strictEqual(await call('src/lib.js', 'sum', [1, 2, 3]), 6);",
      "  assert.strictEqual(await call('src/lib.js', 'nothing'), undefined);",
      "  assert.strictEqual(await get('src/lib.js', 'version'), '1.2.3');",
      "  const r = await exec(['node', '-e', 'console.log(2 + 3)']);",
      "  assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout.trim(), '5');",
      "  await assert.rejects(call('src/lib.js', 'boom'), /real throw/);",
      '};',
    ].join('\n');
    const o = await run('module.exports = 0;', t, { extra: { 'lib.js': lib } });
    assert.equal(o.status, 'pass');
    assert.equal(o.assertions, 6);
  });

  test('a controlled exec is never sent to the worker', async () => {
    const t = "module.exports = async ({ exec, assert }) => { const r = await exec(['node', '-e', 'console.log(1)']); assert.strictEqual([r.code, r.stdout, r.stderr].join('|'), '7|zz|zz'); };\n";
    const o = await run('module.exports = 0;', t, { control: { exec: 0, code: 7, stdout: 'zz', stderr: 'zz', run: false } });
    assert.equal(o.status, 'pass');
    assert.deepEqual(o.exits, [7]);
  });

  test('the report counts the calls and gets a passing test made', async () => {
    const add = 'module.exports = (a, b) => a + b; module.exports.n = 1;';
    const t = (l: string) => `module.exports = async ({ call, get, exec, assert }) => { ${l} assert(true); };\n`;
    assert.equal((await run(add, t("await exec(['node', '-e', '0']);"))).calls, 0);
    assert.equal((await run(add, t("await call('src/add.js', null, 1, 2); await get('src/add.js', 'n');"))).calls, 2);
  });
});

describe('harness pairing (fake children)', () => {
  const child = (exitAfter: number | null, stderr = ''): ChildLike => {
    let settle: (c: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((r) => (settle = r));
    const err = new PassThrough();
    const c: ChildLike = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: err, kill: () => settle(null), exited };
    if (exitAfter !== null) setTimeout(() => { err.write(stderr); setTimeout(() => settle(0), 5); }, exitAfter);
    return c;
  };

  test('the host refuses a pass when the worker exited before the harness did', async () => {
    const token = randomBytes(32).toString('hex');
    const okLine = `\nARCF-HARNESS-RESULT ${token} {"ok":true,"assertions":1,"exits":[]}\n`;
    assert.equal((await pairHarness({ harness: child(120, okLine), worker: child(20), token, timeoutMs: 5000 })).status, 'error');
    assert.equal((await pairHarness({ harness: child(60, okLine), worker: child(null), token, timeoutMs: 5000 })).status, 'pass');
  });

  test('a pass line from a harness that exited non-zero is not a pass', async () => {
    const token = randomBytes(32).toString('hex');
    let settle: (c: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((r) => (settle = r));
    const err = new PassThrough();
    const harness: ChildLike = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: err, kill: () => settle(null), exited };
    setTimeout(() => { err.write(`ARCF-HARNESS-RESULT ${token} {"ok":true,"assertions":1,"exits":[]}\n`); setTimeout(() => settle(3), 5); }, 20);
    const o = await pairHarness({ harness, worker: child(null), token, timeoutMs: 5000 });
    assert.notEqual(o.status, 'pass');
  });

  test('waits for a killed harness to exit before returning a timeout (no process outlives the result)', async () => {
    const slow = (delayMs: number) => {
      let settle: (code: number | null) => void = () => undefined;
      const state = { exited: false };
      const exited = new Promise<number | null>((r) => (settle = r));
      const c: ChildLike = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => void setTimeout(() => { state.exited = true; settle(null); }, delayMs), exited };
      return { child: c, state };
    };
    const harness = slow(200);
    const worker = slow(0);
    const o = await pairHarness({ harness: harness.child, worker: worker.child, token: randomBytes(32).toString('hex'), timeoutMs: 50 });
    assert.equal(o.status, 'timeout');
    assert.equal(harness.state.exited, true);
  });

  test('restsOnExitCodes fails closed when a replay is not repeatable, crashes or gives no report', async () => {
    const out = (status: HarnessOutcome['status'], category: string | null): HarnessOutcome => ({ status, category, assertions: 1, calls: 1, exits: [0], outputs: [{ stdout: '5', stderr: '' }], inspector: false, harnessExit: 0, harnessStderr: '', workerStderr: '' });
    const pass = out('pass', null);
    assert.equal(await restsOnExitCodes(pass, async () => out('error', 'error')), true); // the baseline does not repeat
    for (const badRun of [out('timeout', null), out('error', null), out('error', 'worker_closed'), out('error', 'module_refused'), out('error', 'protocol_error')]) {
      assert.equal(await restsOnExitCodes(pass, async (c) => (c === null ? pass : badRun)), true, badRun.category ?? badRun.status);
    }
    for (const good of [out('assertion_failed', 'assertion_failed'), out('error', 'error'), out('error', 'load_failed')]) {
      // Blank output breaks the test; its recorded output, without running the command, does not.
      assert.equal(await restsOnExitCodes(pass, async (c) => (c === null || c.stdout === '5' ? pass : good)), false, good.category!);
    }
    assert.equal(await restsOnExitCodes({ ...pass, exits: [], outputs: [] }, async () => out('error', null)), false); // no exec, nothing to replay
    // Recorded output too large to keep: output cannot be told from side effects, so a code-dependent test fails closed.
    assert.equal(await restsOnExitCodes({ ...pass, outputs: [null] }, async (c) => (c === null ? pass : out('assertion_failed', 'assertion_failed'))), true);
  });
});
