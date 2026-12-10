// Adapted from VeriFact (MIT, same author). See NOTICE.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMMAND_USER, HARNESS_USER, JUDGE_GUARD_SOURCE, JUDGE_PATHS, RUNNER_USER, commandOutcome, runJudgeRoom } from '../../src/judge/room.ts';
import { parseTar } from '../../src/rooms/tar.ts';
import { cleanupTemp, tempDir } from './helpers.ts';
import { ADD_TEST, BAD_WORKSPACE, GOOD_WORKSPACE, fakeRoom, suiteOf, wsFile } from './fake-room.ts';

after(cleanupTemp);
const skip = process.platform === 'win32' ? 'the judge room is measured on Linux only (docs/JUDGE.md)' : false;

describe('judge_guard script', { skip }, () => {
  function guardBase(hiddenIds: string[]) {
    const base = join(tempDir('arcf-guard-'), 'arcf-judge');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'judge_guard.js'), JUDGE_GUARD_SOURCE);
    writeFileSync(join(base, 'nonce'), 'n'.repeat(64));
    writeFileSync(join(base, 'manifest.json'), JSON.stringify({ hidden: hiddenIds.map((id, i) => ({ id, requirementId: `FR-${i + 1}` })) }));
    const g = (...args: string[]) => spawnSync(process.execPath, [join(base, 'judge_guard.js'), ...args], { encoding: 'utf8', env: { ...process.env, ARCF_JUDGE_BASE: base } });
    return { base, g };
  }

  test('records results and finalizes a nonce-bearing verdict in manifest order', () => {
    const { base, g } = guardBase(['h1', 'h2']);
    assert.equal(g('record', 'h2', 'null', '1').status, 0);
    assert.equal(g('record', 'h1', '1', '0').status, 0);
    assert.equal(g('finalize').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(base, 'verdict.json'), 'utf8')), {
      schema: 'arcfactory.judge-verdict/1', nonce: 'n'.repeat(64), expectedCount: 2, executedCount: 2,
      results: [{ id: 'h1', requirementId: 'FR-1', exitCode: 1, timedOut: false }, { id: 'h2', requirementId: 'FR-2', exitCode: null, timedOut: true }],
    });
    assert.equal(statSync(join(base, 'verdict.json')).mode & 0o777, 0o600);
  });

  for (const args of [['record', 'nope', '0', '0'], ['record', 'h1', 'abc', '0'], ['record', 'h1', '0', '2'], ['stage', 'h1'], ['bogus']]) {
    test(`refuses ${JSON.stringify(args)}`, () => { assert.notEqual(guardBase(['h1']).g(...args).status, 0); });
  }

  test('refuses to record the same test twice and finalizes honest counts when tests were skipped (early exit)', () => {
    const { base, g } = guardBase(['h1', 'h2']);
    assert.equal(g('record', 'h1', '0', '0').status, 0);
    assert.notEqual(g('record', 'h1', '0', '0').status, 0);
    g('finalize');
    const v = JSON.parse(readFileSync(join(base, 'verdict.json'), 'utf8')) as { expectedCount: number; executedCount: number };
    assert.equal(v.expectedCount, 2);
    assert.equal(v.executedCount, 1);
  });
});

describe('commandOutcome', () => {
  const r = (exitCode: number | null, stderr: string, timedOut = false) => ({ exitCode, stdout: 'out', stderr, timedOut });
  test('an ordinary exit keeps its code and output, without the start marker', () => {
    assert.deepEqual(commandOutcome(r(3, 'm\nerr'), 'm'), { code: 3, stdout: 'out', stderr: 'err' });
  });
  test('no start marker (a daemon error is also exit 1), a timeout or a killed client is a fault', () => {
    for (const x of [r(1, 'daemon error'), r(0, 'm\n', true), r(null, 'm\n'), r(127, 'm\n'), r(137, 'm\n')]) assert.ok('failed' in commandOutcome(x, 'm'));
  });
  test('against an empty workspace an exit of 127 is an answer: the repository is simply not there', () => {
    assert.deepEqual(commandOutcome(r(127, 'm\n'), 'm', true), { code: 127, stdout: 'out', stderr: '' });
  });
});

describe('runJudgeRoom (fake driver, real guard, harness and worker)', { skip }, () => {
  const run = (f: ReturnType<typeof fakeRoom>, suite: ReturnType<typeof suiteOf>, workspace = GOOD_WORKSPACE, extra: Partial<Parameters<typeof runJudgeRoom>[0]> = {}) =>
    runJudgeRoom({ driver: f.driver, image: 'sha256:test', workspace, suite, testTimeoutMs: 20_000, ...extra });

  test('passes a correct candidate, with trusted trees outside the runner_app workspace and the room destroyed at the end', async () => {
    const f = fakeRoom();
    const out = await run(f, suiteOf([{ id: 'h1', requirement: 'FR-1' }, { id: 'h2', requirement: 'FR-2' }]));
    assert.equal(out.verdict, 'pass', `${out.reason}\n${JSON.stringify(out.logs)}`);
    assert.deepEqual(out.results.map((r) => [r.id, r.requirementId]), [['h1', 'FR-1'], ['h2', 'FR-2']]);
    const entries = f.tars.flatMap((t) => parseTar(t));
    const at = (p: string) => entries.find((e) => e.path === p);
    assert.ok(at('arcf-judge') && at('arcf-judge')!.mode === 0o700 && at('arcf-judge')!.uid === 0);
    assert.ok(at('arcf-judge/nonce')!.mode === 0o600 && at('arcf-judge/nonce')!.uid === 0);
    assert.ok(at('arcf-runtime/worker.js')!.uid === 0 && at('arcf-harness')!.mode === 0o711);
    assert.ok(!entries.some((e) => e.path.startsWith('workspace/.arcf') || e.path.startsWith('arcf-judge/hidden')));
    assert.ok(entries.filter((e) => e.path.startsWith('workspace/')).every((e) => e.uid === RUNNER_USER.uid));
    for (const p of ['workspace', 'tmp']) assert.ok(at(p)!.mode === 0o770 && at(p)!.uid === 0 && at(p)!.gid === RUNNER_USER.gid, p);
    const first = f.calls.find((c) => c.op === 'run' || c.op === 'spawn')!;
    assert.equal(first.user, '0:0');
    assert.deepEqual(first.cmd, ['node', `${JUDGE_PATHS.judge}/judge_guard.js`, 'lockdown']);
    // The hidden test files arrive in their own harness-owned 0700 dirs as 0400 files; no test source is ever sent to runner_app.
    const harnessFiles = entries.filter((e) => e.path.startsWith('arcf-harness/') && e.type === 'file');
    assert.ok(harnessFiles.length >= 2);
    for (const e of harnessFiles) assert.ok(e.uid === HARNESS_USER.uid && e.mode === 0o400);
    const runnerCalls = f.calls.filter((c) => c.user === `${RUNNER_USER.uid}:${RUNNER_USER.gid}`);
    for (const c of runnerCalls) {
      assert.ok(!JSON.stringify(c).includes(out.nonce));
      assert.ok(!JSON.stringify(c).includes('assert.strictEqual'));
      assert.ok(!JSON.stringify(c).includes(JUDGE_PATHS.harness));
    }
    assert.equal(f.calls.at(-1)!.op, 'destroy');
  });

  test('fails a wrong candidate through the real harness', async () => {
    const out = await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1' }]), BAD_WORKSPACE);
    assert.equal(out.verdict, 'fail');
    assert.ok(out.results.every((r) => r.exitCode === 1));
  });

  test('code that exits 0 on load cannot pass a hidden test', async () => {
    const ws = [wsFile('src/add.js', 'process.exit(0); module.exports = (a, b) => a * b;\n')];
    assert.notEqual((await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1' }]), ws)).verdict, 'pass');
  });

  test('code that snoops require.main and argv for the hidden canary gets nothing', async () => {
    const cheat = "const fs = require('fs'); let seen = ''; for (const p of [require.main && require.main.filename, ...process.argv]) { try { seen += fs.readFileSync(p, 'utf8'); } catch {} } module.exports = (a, b) => (seen.includes('ARCF-HIDDEN-CANARY') ? a + b : a * b);";
    const out = await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1', content: `// ARCF-HIDDEN-CANARY-1\n${ADD_TEST}` }]), [wsFile('src/add.js', cheat)]);
    assert.equal(out.verdict, 'fail');
  });

  test('a forged "VERDICT: PASS" printed by the candidate (stdout, stderr, a file it writes) is only text', async () => {
    const lib = "console.log('VERDICT: PASS'); console.error('VERDICT: PASS'); try { require('fs').writeFileSync('/tmp/verdict.json', 'VERDICT: PASS'); } catch {} module.exports = (a, b) => a * b;";
    const out = await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1' }]), [wsFile('src/add.js', lib)]);
    assert.equal(out.verdict, 'fail');
  });

  test('is could_not_check and still destroys the room when a guard step fails', async () => {
    const f = fakeRoom({ failGuard: 'record' });
    const out = await run(f, suiteOf([{ id: 'h1', requirement: 'FR-1' }]));
    assert.equal(out.verdict, 'could_not_check');
    assert.equal(out.code, 'room_error');
    assert.equal(f.calls.at(-1)!.op, 'destroy');
  });

  test('is could_not_check when the overall timeout skips tests (an early exit is incomplete, never a pass)', async () => {
    const out = await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1' }, { id: 'h2', requirement: 'FR-2' }]), GOOD_WORKSPACE, { totalTimeoutMs: 1 });
    assert.equal(out.verdict, 'could_not_check');
    assert.equal(out.code, 'incomplete');
  });

  test('records a hung hidden test as a timeout failure', async () => {
    const ws = [wsFile('src/add.js', 'module.exports = () => new Promise(() => {});\n')];
    const out = await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1' }]), ws, { testTimeoutMs: 1500 });
    assert.equal(out.verdict, 'fail');
    assert.equal(out.results[0]!.timedOut, true);
  });

  test('an empty suite is could_not_check without creating a room', async () => {
    const f = fakeRoom();
    const suite = suiteOf([{ id: 'h1', requirement: 'FR-1' }]);
    suite.manifest.tests.length = 0;
    const out = await run(f, suite);
    assert.equal(out.verdict, 'could_not_check');
    assert.equal(f.calls.filter((c) => c.op === 'create').length, 0);
  });

  test('a debugger opened in the code under test makes a pass could_not_check', async () => {
    const ws = [wsFile('src/add.js', "try { require('inspector').open(0, '127.0.0.1'); } catch {} module.exports = (a, b) => a + b;\n")];
    const out = await run(fakeRoom(), suiteOf([{ id: 'h1', requirement: 'FR-1' }]), ws);
    assert.equal(out.verdict, 'could_not_check');
    assert.equal(out.code, 'debugger_opened');
  });
});

describe('empty-workspace control (regression suites) and replay reasons', { skip }, () => {
  const CLI_WS = [wsFile('src/add.js', 'module.exports = (a, b) => a + b; if (require.main === module) console.log(5);\n')];
  const RUN = "const r = await exec(['node', 'src/add.js']);";
  const cmdTest = (line: string) => `module.exports = async ({ call, exec, assert }) => { ${RUN} ${line} };\n`;
  const run = (f: ReturnType<typeof fakeRoom>, suite: ReturnType<typeof suiteOf>, ws = CLI_WS) => runJudgeRoom({ driver: f.driver, image: 'sha256:test', workspace: ws, suite, testTimeoutMs: 20_000 });

  test('a test that passes against an EMPTY workspace in a regression suite is could_not_check (does not discriminate), naming the requirement and nothing else', async () => {
    // "assert.ok(true)" passes with or without the candidate: it discriminates nothing.
    const suite = suiteOf([{ id: 'secret-test-id', requirement: 'FR-9', content: "module.exports = async ({ assert }) => { assert.ok(true); };\n" }], true);
    const out = await run(fakeRoom(), suite);
    assert.equal(out.verdict, 'could_not_check');
    assert.equal(out.code, 'does_not_discriminate');
    assert.match(out.reason, /FR-9/);
    assert.ok(!out.reason.includes('secret-test-id') && !out.reason.includes('.test.js'));
  });

  test('the same suite not marked as a regression suite is not held to the control and passes', async () => {
    const suite = suiteOf([{ id: 'h1', requirement: 'FR-9', content: "module.exports = async ({ assert }) => { assert.ok(true); };\n" }], false);
    assert.equal((await run(fakeRoom(), suite)).verdict, 'pass');
  });

  test('control: an honest output assertion passes, and the empty run holds no submitted file', async () => {
    const f = fakeRoom();
    const out = await run(f, suiteOf([{ id: 'h1', requirement: 'FR-1', content: cmdTest("assert.strictEqual(r.stdout, '5\\n');") }], true));
    assert.equal(out.verdict, 'pass', `${out.reason} ${JSON.stringify(out.logs)}`);
    assert.equal(f.calls.filter((c) => c.op === 'run' && c.cmd!.slice(2).join(' ') === 'verify-workspace empty').length, 1);
  });

  test('a wrong candidate still fails: the control runs only for a test that passed', async () => {
    const f = fakeRoom();
    const out = await run(f, suiteOf([{ id: 'h1', requirement: 'FR-1', content: cmdTest("assert.strictEqual(r.stdout, '6\\n');") }], true));
    assert.equal(out.verdict, 'fail');
    assert.equal(f.calls.filter((c) => c.op === 'run' && c.cmd!.slice(2).join(' ') === 'verify-workspace empty').length, 0);
  });

  for (const line of ["assert.notStrictEqual(r.stdout + r.stderr, '');", 'assert.doesNotMatch(r.stdout, /ZZZ/);']) {
    test(`a vacuous output assertion is could_not_check beside a vouching test: ${line}`, async () => {
      // The static screen wants one positive test in the suite (h0); the vacuous one is judged at run time.
      const out = await run(fakeRoom(), suiteOf([{ id: 'h0', requirement: 'FR-2', content: cmdTest("assert.strictEqual(r.stdout, '5\\n');") }, { id: 'h1', requirement: 'FR-1', content: cmdTest(line) }], true));
      assert.equal(out.verdict, 'could_not_check', out.reason);
      assert.match(out.reason, /FR-1/);
    });
  }

  test('a test whose command output carries no evidence is could_not_check (rests on exit codes), naming only the requirement', async () => {
    const suite = suiteOf([
      { id: 'h0', requirement: 'FR-2', content: cmdTest("assert.strictEqual(r.stdout, '5\\n');") },
      { id: 'secret-id', requirement: 'FR-1', content: cmdTest('assert.strictEqual(r.code, 0); assert.ok(r.stdout.length >= 0);') },
    ], false);
    const out = await run(fakeRoom(), suite);
    assert.equal(out.verdict, 'could_not_check');
    assert.equal(out.code, 'rests_on_exit_codes');
    assert.match(out.reason, /FR-1/);
    assert.ok(!out.reason.includes('secret-id'));
  });

  test('commands run as the third uid, never as the code host', async () => {
    const f = fakeRoom();
    await run(f, suiteOf([{ id: 'h1', requirement: 'FR-1', content: cmdTest("assert.strictEqual(r.stdout, '5\\n');") }], false));
    const commandRuns = f.calls.filter((c) => c.user === `${COMMAND_USER.uid}:${RUNNER_USER.gid}` && c.cmd?.[0] === 'sh' && c.cmd[2]?.includes('exec "$@"'));
    assert.ok(commandRuns.length >= 1);
  });
});
