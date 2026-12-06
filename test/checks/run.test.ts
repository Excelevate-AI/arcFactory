import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from '../../src/checks/index.ts';
import { digestOf } from '../../src/domain/digest.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
