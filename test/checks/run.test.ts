import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from '../../src/checks/index.ts';
import { digestOf } from '../../src/domain/digest.ts';
import { existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { HEAD, fixedClock, nodeCheck, tempDir } from './helpers.ts';

test('exit 0 records a pass receipt bound to definition, head and environment', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('unit', 'console.log("all good")');
    const r = await runCheck(def, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1' });
    assert.equal(r.state, 'pass');
    assert.equal(r.cause, undefined);
    assert.equal(r.exitCode, 0);
    assert.equal(r.checkId, 'unit');
    assert.equal(r.candidateHead, HEAD);
    assert.equal(r.definitionDigest, digestOf(def));
    assert.equal(r.startedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(r.environment.platform, process.platform);
    assert.equal(r.environment.node, process.version);
    assert.ok(r.environment.cwd.length > 0);
    assert.match(r.outputExcerpt, /all good/);
    assert.ok(r.durationMs >= 0);
  } finally { t.cleanup(); }
});

test('nonzero exit is fail/exit_nonzero with the exit code and stderr captured', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('unit', 'console.error("boom: assertion x"); process.exit(3)');
    const r = await runCheck(def, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1' });
    assert.equal(r.state, 'fail');
    assert.equal(r.cause, 'exit_nonzero');
    assert.equal(r.exitCode, 3);
    assert.match(r.outputExcerpt, /boom: assertion x/);
  } finally { t.cleanup(); }
});

test('missing executable is blocked/spawn_error, not fail', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('lint', '', { command: 'arcf-definitely-not-a-real-binary', args: [] });
    const r = await runCheck(def, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1' });
    assert.equal(r.state, 'blocked');
    assert.equal(r.cause, 'spawn_error');
    assert.equal(r.exitCode, null);
    assert.match(r.outputExcerpt, /ENOENT/);
  } finally { t.cleanup(); }
});

test('timeout is blocked/timeout and the process does not outlive the check', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('slow', 'setInterval(()=>{},1000)', { timeoutMs: 300 });
    const started = Date.now();
    const r = await runCheck(def, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1' });
    assert.equal(r.state, 'blocked');
    assert.equal(r.cause, 'timeout');
    assert.equal(r.exitCode, null);
    assert.ok(Date.now() - started < 8000, 'returned promptly');
  } finally { t.cleanup(); }
});

test('timeout kills grandchildren too (process tree)', async () => {
  const t = tempDir();
  try {
    const marker = join(t.dir, 'alive.txt');
    // Parent spawns a grandchild that would write a marker after 1.5s, then hangs.
    const grandchild = `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'x'),1500);setInterval(()=>{},1000)`;
    const parent = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});setInterval(()=>{},1000)`;
    const def = nodeCheck('tree', parent, { timeoutMs: 400 });
    const r = await runCheck(def, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1' });
    assert.equal(r.cause, 'timeout');
    await new Promise((res) => setTimeout(res, 2500));
    assert.equal(existsSync(marker), false, 'grandchild was killed with the tree');
  } finally { t.cleanup(); }
});

test('the four outcomes are mutually distinguishable by (state, cause)', async () => {
  const t = tempDir();
  try {
    const o = { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'r' };
    const rs = await Promise.all([
      runCheck(nodeCheck('a', ''), o),
      runCheck(nodeCheck('b', 'process.exit(1)'), o),
      runCheck(nodeCheck('c', 'setInterval(()=>{},1000)', { timeoutMs: 200 }), o),
      runCheck(nodeCheck('d', '', { command: 'arcf-no-such-bin' }), o),
    ]);
    const keys = rs.map((r) => `${r.state}/${r.cause ?? ''}`);
    assert.deepEqual(keys, ['pass/', 'fail/exit_nonzero', 'blocked/timeout', 'blocked/spawn_error']);
  } finally { t.cleanup(); }
});

const opts = (dir: string, extra: object = {}) => ({ cwd: dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1', ...extra });

test('excerpt is bounded to 4000 chars, keeps the tail, while the digest covers all output', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('big', 'process.stdout.write("HEAD-MARK" + "x".repeat(50000) + "TAIL-MARK")');
    const r = await runCheck(def, opts(t.dir));
    assert.ok(r.outputExcerpt.length <= 4000);
    assert.match(r.outputExcerpt, /TAIL-MARK$/);
    assert.doesNotMatch(r.outputExcerpt, /HEAD-MARK/);
    // independent expected value: sha256 of the known 50018 bytes
    const expected = createHash('sha256').update('HEAD-MARK' + 'x'.repeat(50000) + 'TAIL-MARK').digest('hex');
    assert.equal(r.outputDigest, expected);
  } finally { t.cleanup(); }
});

test('digest still covers full output when it exceeds maxOutputBytes', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('big', 'process.stdout.write("y".repeat(100000))');
    const r = await runCheck(def, opts(t.dir, { maxOutputBytes: 1000 }));
    assert.equal(r.outputDigest, createHash('sha256').update('y'.repeat(100000)).digest('hex'));
    assert.ok(r.outputExcerpt.length <= 1000);
  } finally { t.cleanup(); }
});

test('secrets in output never reach the excerpt', async () => {
  const t = tempDir();
  try {
    const script = [
      'console.log("key AKIAABCDEFGHIJKLMNOP end")',
      'console.log("gh ghp_abcdefghijklmnopqrstuvwxyz0123456789")',
      'console.log("openai sk-abcdefghijklmnopqrstuvwx")',
      'console.log("Authorization: Bearer eyJhbGciOi.payload.sig")',
      'console.log("password=hunter2 token=abc123 secret=s3cr3t")',
      'console.log("-----BEGIN RSA PRIVATE KEY-----\\nMIIEabc\\n-----END RSA PRIVATE KEY-----")',
      'console.log("kept: ordinary line")',
    ].join(';');
    const r = await runCheck(nodeCheck('leaky', script), opts(t.dir));
    for (const leak of ['AKIAABCDEFGHIJKLMNOP', 'ghp_abcdef', 'sk-abcdef', 'eyJhbGciOi', 'hunter2', 'abc123', 's3cr3t', 'MIIEabc', 'BEGIN RSA']) {
      assert.ok(!r.outputExcerpt.includes(leak), `leaked ${leak}`);
    }
    assert.match(r.outputExcerpt, /kept: ordinary line/);
    // the digest is of the real, unredacted output
    assert.notEqual(r.outputDigest, createHash('sha256').update(r.outputExcerpt).digest('hex'));
  } finally { t.cleanup(); }
});

test('receipt id is deterministic from runId, check, head and start time', async () => {
  const t = tempDir();
  try {
    const a = await runCheck(nodeCheck('u', ''), opts(t.dir));
    const b = await runCheck(nodeCheck('u', ''), opts(t.dir));
    const c = await runCheck(nodeCheck('u', ''), opts(t.dir, { runId: 'run-2' }));
    const d = await runCheck(nodeCheck('u', ''), opts(t.dir, { candidateHead: 'c'.repeat(40) }));
    assert.equal(a.id, b.id);
    assert.notEqual(a.id, c.id);
    assert.notEqual(a.id, d.id);
  } finally { t.cleanup(); }
});

test('def.cwd runs in that subdirectory and an escaping cwd is blocked without running', async () => {
  const t = tempDir();
  try {
    mkdirSync(join(t.dir, 'pkg'));
    const ok = await runCheck(nodeCheck('sub', 'console.log(process.cwd())', { cwd: 'pkg' }), opts(t.dir));
    assert.equal(ok.state, 'pass');
    assert.match(ok.outputExcerpt, /pkg\s*$/);
    assert.ok(ok.environment.cwd.endsWith(join(sep, 'pkg')));

    const marker = join(t.dir, 'ran.txt');
    const esc = await runCheck(nodeCheck('esc', `require("fs").writeFileSync(${JSON.stringify(marker)},"x")`, { cwd: '../..' }), opts(t.dir));
    assert.equal(esc.state, 'blocked');
    assert.equal(esc.cause, 'spawn_error');
    assert.equal(existsSync(marker), false);
  } finally { t.cleanup(); }
});

test('a nonexistent working directory is blocked/spawn_error, and runCheck never throws', async () => {
  const r = await runCheck(nodeCheck('x', ''), opts(join(tmpdir(), 'arcf-no-such-dir-xyz')));
  assert.equal(r.state, 'blocked');
  assert.equal(r.cause, 'spawn_error');
});

test('extra env reaches the child and is not recorded in the receipt', async () => {
  const t = tempDir();
  try {
    const r = await runCheck(nodeCheck('e', 'process.exit(process.env.ARCF_FLAG === "on" ? 0 : 9)'), opts(t.dir, { env: { ARCF_FLAG: 'on' } }));
    assert.equal(r.state, 'pass');
    assert.ok(!JSON.stringify(r).includes('ARCF_FLAG'));
  } finally { t.cleanup(); }
});

test('on Windows a .cmd shim with a cmd.exe metacharacter in an argument is blocked before any process starts', async (t) => {
  const { dir, cleanup } = tempDir(); t.after(cleanup);
  const receipt = await runCheck(
    { id: 'u', kind: 'test', command: 'npm', args: ['test', 'a & calc'], timeoutMs: 5000, required: true },
    { cwd: dir, candidateHead: HEAD, clock: fixedClock(), runId: 'r1', spawn: { platform: 'win32', exists: (p) => p === 'C:\\bin\\npm.cmd' }, env: { PATH: 'C:\\bin' } },
  );
  assert.equal(receipt.state, 'blocked');
  assert.equal(receipt.cause, 'spawn_error');
  assert.match(receipt.outputExcerpt, /argument 2 contains a character cmd\.exe would interpret/);
});

test('a Slack token in a check\'s output is masked in the receipt excerpt (one rule list shared with the packet)', async () => {
  const t = tempDir();
  try {
    const def = nodeCheck('unit', 'console.log("notify via xoxb-123456789012-abcdefABCDEF1234 and DB postgres://admin:hunter2hunter2@db.internal/prod")');
    const r = await runCheck(def, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'run-1' });
    assert.ok(!r.outputExcerpt.includes('xoxb-123456789012'), r.outputExcerpt);
    assert.ok(!r.outputExcerpt.includes('hunter2hunter2'), r.outputExcerpt);
    assert.match(r.outputExcerpt, /REDACTED/);
  } finally { t.cleanup(); }
});
