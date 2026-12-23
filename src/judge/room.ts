// Adapted from VeriFact (MIT, same author). See NOTICE.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTar } from '../rooms/tar.ts';
import type { TarInput } from '../rooms/tar.ts';
import type { RoomDriver, RoomExecResult, RoomHandle } from '../rooms/types.ts';
import { childLike, HARNESS_SOURCE, NODE_FLAGS, pairHarness, restsOnExitCodes, TEST_FAILURES, WORKER_SOURCE } from './harness-runtime.ts';
import type { CommandOutcome, CommandRequest, ExecControl, HarnessOutcome } from './harness-runtime.ts';
import type { JudgeSuite } from './suite.ts';
import { parseVerdict } from './verdict.ts';
import type { ParsedVerdict } from './verdict.ts';

/** Unprivileged identity for the code under test (the "code host"; owns /workspace). Applied by `docker exec -u`, no capability needed. */
export const RUNNER_USER = { name: 'runner_app', uid: 10001, gid: 10001 } as const;
/** Separate identity for the hidden-test harness: holds the test source and the pass authority. */
export const HARNESS_USER = { name: 'judge_harness', uid: 10002, gid: 10002 } as const;
/** Identity for the commands a hidden test runs: shares files with the code host through the group, but cannot signal, debug or open it. */
export const COMMAND_USER = { name: 'command_app', uid: 10003, gid: RUNNER_USER.gid } as const;
const RUNNER = `${RUNNER_USER.uid}:${RUNNER_USER.gid}`;
const HARNESS = `${HARNESS_USER.uid}:${HARNESS_USER.gid}`;
const COMMAND = `${COMMAND_USER.uid}:${COMMAND_USER.gid}`;
const ROOT = '0:0';

/** Root-owned trees outside the runner_app-writable /workspace. */
export const JUDGE_PATHS = {
  judge: '/arcf-judge',
  runtime: '/arcf-runtime',
  harness: '/arcf-harness',
} as const;

/**
 * Run as each untrusted uid in turn: kill its processes, open the directories only it can open to the group, then remove everything. Root checks the
 * result before any test runs.
 */
const wipe = (uid: number) =>
  `kill -9 -1 2>/dev/null; cd /; find /workspace /tmp -mindepth 1 -type d -user ${uid} ! -perm -0770 -exec chmod ug+rwx {} \\; 2>/dev/null; find /workspace /tmp -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null; true`;
/**
 * Starts one command (`sh -c START arcf <marker> <command...>`). The marker proves that it started: an error of docker itself also ends with exit code 1.
 * The umask applies to this process only, and lockdown leaves it nothing to write outside /workspace and /tmp.
 */
const START = 'printf "%s\\n" "$1" >&2; shift; umask 002; exec "$@"';
/** As when the worker ran commands through spawnSync. */
const MAX_COMMAND_OUTPUT = 16 * 1024 * 1024;

/**
 * `docker exec` reports a failed start as 125 to 127 and a death by signal n as 128 + n. Neither is an answer of the command, so a program that exits with
 * one of these codes by itself also counts as failed. `anyCode` is for the run against an empty workspace, which can only withhold a pass: there a program
 * that is missing (127) or dies is simply what the command does without the repository.
 */
export function commandOutcome(r: RoomExecResult, marker: string, anyCode = false): CommandOutcome {
  if (r.timedOut) return { failed: 'timed out' };
  if (r.exitCode === null) return { failed: 'killed, or printed too much' };
  if (!r.stderr.startsWith(`${marker}\n`)) return { failed: 'did not start' };
  if (!anyCode && ((r.exitCode >= 125 && r.exitCode <= 127) || (r.exitCode > 128 && r.exitCode <= 192))) return { failed: `did not start or was killed (${r.exitCode})` };
  return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr.slice(marker.length + 1) };
}
/**
 * Whether a failed command leaves its further run unfinished. Only 125 to 127 from a command that did start is still an answer there: a replay that skips a
 * build gets it from the program that was not built. A timeout, a failed start, no exit code, too much output, or a signal (129 to 192) says nothing about the test.
 */
function noAnswer(r: RoomExecResult, marker: string): boolean {
  const any = commandOutcome(r, marker, true);
  return 'failed' in any || any.code > 127;
}
const GUARD = `${JUDGE_PATHS.judge}/judge_guard.js`;

/**
 * judge_guard (root): owns /arcf-judge (0700). Records one result per manifest test and writes verdict.json (0600) carrying the per-run nonce that
 * runner_app and the harness can never read. Root has no CAP_SETUID under --cap-drop=ALL, so the host starts every room process with `docker exec -u`.
 */
export const JUDGE_GUARD_SOURCE = String.raw`'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const base = process.env.ARCF_JUDGE_BASE || '/arcf-judge';
const [cmd, ...a] = process.argv.slice(2);
const die = (m) => { process.stderr.write('judge_guard: ' + m + '\n'); process.exit(2); };
const M = JSON.parse(fs.readFileSync(path.join(base, 'manifest.json'), 'utf8'));
const J = path.join(base, 'results.jsonl');
const read = () => fs.existsSync(J) ? fs.readFileSync(J, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const find = (id) => M.hidden.find((x) => x.id === id) || null;
/**
 * Invariant: no path is both writable by an untrusted uid (runner_app, command_app) and reachable by the harness user. Root owns the two runner_app
 * trees, so their 0770 mode cannot be changed by runner_app. Everything else loses world-write (/var/tmp, /dev/shm, /dev/mqueue, ...); anything that
 * cannot be fixed fails closed.
 */
const sharedOk = (p) => {
  const st = fs.lstatSync(p);
  if (!st.isDirectory() || st.uid !== 0 || st.gid !== 10001 || (st.mode & 0o7777) !== 0o770) die('unsafe ' + p);
};
/** No process of an earlier test or attempt is left, under any room uid (zombies cannot run). Killed ones get a moment to go. */
function verifyIdle() {
  if (process.env.ARCF_JUDGE_BASE) return; // unit tests on the host
  const ROOM_UIDS = [10001, 10002, 10003];
  const running = () => fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).some((n) => {
    let t;
    try { t = fs.readFileSync('/proc/' + n + '/status', 'utf8'); } catch { return false; }
    const uids = (/^Uid:\s+(.*)$/m.exec(t) || ['', ''])[1].split(/\s+/).map(Number);
    return !/^State:\s+[ZX]/m.test(t) && uids.some((u) => ROOM_UIDS.includes(u));
  });
  for (let i = 0; running(); i++) {
    if (i >= 30) die('a process of an earlier attempt is still running');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}
/** /workspace holds exactly the submitted files, byte for byte (or nothing at all), and /tmp is empty. */
function verifyWorkspace(empty) {
  const host = process.env.ARCF_JUDGE_BASE; // unit tests on the host
  const root = (host ? path.dirname(base) : '') + '/workspace';
  const W = empty ? { dirs: [], files: [] } : JSON.parse(fs.readFileSync(path.join(base, 'workspace.json'), 'utf8'));
  const dirs = new Set(W.dirs), files = new Map(W.files);
  let seen = 0;
  const walk = (rel) => {
    for (const n of fs.readdirSync(root + '/' + rel)) {
      const r = rel ? rel + '/' + n : n, p = root + '/' + r, st = fs.lstatSync(p);
      seen++;
      if (st.isDirectory()) { if (!dirs.has(r)) die('unexpected directory'); walk(r); }
      else if (!st.isFile() || st.nlink !== 1 || files.get(r) !== crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')) die('workspace differs from the submitted files');
    }
  };
  walk('');
  if (seen !== dirs.size + files.size) die('workspace is incomplete');
  if (host) return;
  for (const p of ['/workspace', '/tmp']) sharedOk(p);
  if (fs.readdirSync('/tmp').length !== 0) die('/tmp is not empty');
}
function lockdown() {
  const UNTRUSTED = [10001, 10003], SHARED = ['/workspace', '/tmp'];
  for (const p of SHARED) sharedOk(p);
  const walk = (p) => {
    if (p === '/proc' || p === '/sys' || SHARED.includes(p)) return;
    let st = fs.lstatSync(p);
    if (st.isSymbolicLink() || st.isCharacterDevice() || st.isBlockDevice()) return;
    if (st.mode & 0o002) {
      fs.chmodSync(p, st.mode & 0o7777 & ~0o002);
      st = fs.lstatSync(p);
    }
    if (st.mode & 0o002 || UNTRUSTED.includes(st.uid) || (st.gid === 10001 && st.mode & 0o020)) die('worker-writable path outside its trees: ' + p);
    if (!st.isDirectory()) return;
    let names;
    try { names = fs.readdirSync(p); } catch (e) { if (st.mode & 0o001) throw e; return; }
    for (const n of names) walk(p === '/' ? '/' + n : p + '/' + n);
  };
  walk('/');
}
if (cmd === 'record') {
  const [id, code, to] = a; const f = find(id); if (!f) die('unknown test');
  if (read().some((r) => r.id === id)) die('already recorded');
  if (!/^(null|\d{1,3})$/.test(code || '') || !/^[01]$/.test(to || '')) die('bad result');
  fs.appendFileSync(J, JSON.stringify({ id, requirementId: f.requirementId, exitCode: code === 'null' ? null : Number(code), timedOut: to === '1' }) + '\n', { mode: 0o600 });
} else if (cmd === 'lockdown') {
  // Host unit tests point ARCF_JUDGE_BASE at a temp dir; in the room nothing can set it for this root exec.
  if (!process.env.ARCF_JUDGE_BASE) lockdown();
} else if (cmd === 'verify-workspace') {
  if (a.length > 0 && a.join(' ') !== 'empty') die('unknown mode');
  verifyIdle();
  verifyWorkspace(a.length > 0);
} else if (cmd === 'finalize') {
  verifyIdle();
  const order = M.hidden.map((x) => x.id);
  const rs = read().sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id));
  const v = {
    schema: 'arcfactory.judge-verdict/1',
    nonce: fs.readFileSync(path.join(base, 'nonce'), 'utf8').trim(),
    expectedCount: M.hidden.length,
    executedCount: rs.length,
    results: rs,
  };
  const out = path.join(base, 'verdict.json');
  fs.writeFileSync(out, JSON.stringify(v), { mode: 0o600 }); fs.chmodSync(out, 0o600);
} else die('unknown command');
`;

/** The judge's driver: the five room methods, plus a tar copy-in (owner and mode applied by the daemon) and a streaming exec for the harness and worker pipes. */
export interface JudgeDriver extends RoomDriver {
  copyInTar(handle: RoomHandle, tar: Buffer, roomDest: string): Promise<void>;
  spawnExec(handle: RoomHandle, cmd: string[], opts: { user: string; workdir?: string; tmpdir?: string }): ChildProcess;
}

/** A file of the candidate as committed: its path, whether it is executable, and its bytes. */
export interface WorkspaceFile { path: string; executable: boolean; data: Buffer }

/** Why a further run of a passing hidden test (a replay, or the run against an empty workspace) did not finish. Never leaves the host. */
export interface ReplayNote {
  id: string;
  run: 'empty_workspace' | 'replay';
  exec: number | null;
  ended: 'timeout' | 'fault' | 'not_repeated';
  detail: string;
  elapsedMs: number;
  limitMs: number;
}

/** Fixed vocabulary for why a run did not end as pass or fail. Never free text from a test, the code under test or the room. */
export type RoomCode =
  | 'invalid_input' | 'does_not_discriminate' | 'control_unfinished' | 'rests_on_exit_codes' | 'debugger_opened' | 'room_error' | 'incomplete' | 'no_verdict';

export interface RoomOutcome extends ParsedVerdict {
  nonce: string;
  code: RoomCode | null;
  /** Host-side logs for local inspection only. Never passed to the maker (see retry.ts). */
  logs: { id: string; exitCode: number | null; timedOut: boolean; stderr: string }[];
  /** Host-side only, like `logs`. */
  replays: ReplayNote[];
}

/**
 * One fresh offline judge (`--network=none`, no egress, no secrets, cap-drop ALL) with four identities: root (guard, nonce, verdict), runner_app (code host,
 * owns /workspace), command_app (commands of hidden tests) and the harness (hidden test source and pass authority). Every failure path is `could_not_check`;
 * the room is always destroyed. When `suite.manifest.regression` is set, every passing test is also run against an EMPTY workspace and must fail there.
 */
export async function runJudgeRoom(o: {
  driver: JudgeDriver;
  /** Image reference, normally the resolved image id (`sha256:...`). */
  image: string;
  workspace: readonly WorkspaceFile[];
  suite: JudgeSuite;
  testTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** How long a killed command may take to end before the run is could_not_check. */
  commandGraceMs?: number;
}): Promise<RoomOutcome> {
  const nonce = randomBytes(32).toString('hex');
  const logs: RoomOutcome['logs'] = [];
  const replays: ReplayNote[] = [];
  const tests = o.suite.manifest.tests;
  const expected = tests.length;
  const regression = o.suite.manifest.regression;
  const finish = (p: ParsedVerdict, code: RoomCode | null = null): RoomOutcome => ({ ...p, nonce, code, logs, replays });
  const cnc = (code: RoomCode, reason: string) => finish(parseVerdict({ verdictJson: null, nonce, expected, error: reason }), code);
  const reqOf = (ids: readonly string[]): string => [...new Set(ids.map((id) => tests.find((t) => t.id === id)?.requirement ?? '?'))].sort().join(', ');

  if (expected === 0) return cnc('invalid_input', 'the suite has no tests');
  for (const t of tests) if (!o.suite.files.has(t.filename)) return cnc('invalid_input', 'a test file of the suite is missing');

  const stage = mkdtempSync(join(tmpdir(), 'arcf-judge-'));
  let room: RoomHandle | undefined;
  try {
    // 1. One archive: root-only judge tree, root-owned runtime, unlistable harness root, and the runner_app workspace. Nothing trusted lives under /workspace.
    const manifest = { hidden: tests.map((t) => ({ id: t.id, requirementId: t.requirement })) };
    // Root owns both runner_app trees and runner_app gets access through its group, so it cannot chmod, rename or replace them, and the harness user
    // cannot traverse them. /tmp is therefore the worker's private temp dir; each hidden test gets its own inside its private harness dir.
    const wsItems: TarInput[] = [
      { path: 'tmp', type: 'dir', mode: 0o770, uid: 0, gid: RUNNER_USER.gid },
      { path: 'workspace', type: 'dir', mode: 0o770, uid: 0, gid: RUNNER_USER.gid },
      ...workspaceItems(o.workspace),
    ];
    const submitted = wsItems.slice(2).map((i) => ({ ...i, rel: i.path.slice('workspace/'.length) }));
    const workspaceManifest = {
      dirs: submitted.filter((i) => i.type === 'dir').map((i) => i.rel),
      files: submitted.filter((i) => i.type === 'file').map((i) => [i.rel, createHash('sha256').update(i.data!).digest('hex')]),
    };
    const wsTar = buildTar(wsItems);
    const emptyTar = buildTar(wsItems.slice(0, 2)); // /tmp and /workspace, with nothing in them
    const items: TarInput[] = [
      { path: 'arcf-judge', type: 'dir', mode: 0o700, uid: 0 },
      { path: 'arcf-judge/nonce', type: 'file', mode: 0o600, uid: 0, data: Buffer.from(nonce) },
      { path: 'arcf-judge/judge_guard.js', type: 'file', mode: 0o700, uid: 0, data: Buffer.from(JUDGE_GUARD_SOURCE) },
      { path: 'arcf-judge/manifest.json', type: 'file', mode: 0o600, uid: 0, data: Buffer.from(JSON.stringify(manifest)) },
      { path: 'arcf-judge/workspace.json', type: 'file', mode: 0o600, uid: 0, data: Buffer.from(JSON.stringify(workspaceManifest)) },
      { path: 'arcf-runtime', type: 'dir', mode: 0o755, uid: 0 },
      { path: 'arcf-runtime/worker.js', type: 'file', mode: 0o644, uid: 0, data: Buffer.from(WORKER_SOURCE) },
      { path: 'arcf-runtime/harness.js', type: 'file', mode: 0o644, uid: 0, data: Buffer.from(HARNESS_SOURCE) },
      { path: 'arcf-harness', type: 'dir', mode: 0o711, uid: 0 },
      ...wsItems,
    ];

    // 2. Fresh offline room.
    room = await o.driver.create({ role: 'judge', image: o.image });
    await o.driver.copyInTar(room, buildTar(items), '/');

    const h = room;
    const deadline = Date.now() + (o.totalTimeoutMs ?? 300_000);
    const testTimeout = o.testTimeoutMs ?? 120_000;
    const guard = async (args: string[]) => {
      const r = await o.driver.run(h, ['node', GUARD, ...args], { user: ROOT, timeoutMs: 30_000 });
      if (r.exitCode !== 0) throw new Error(`judge guard ${args[0]} failed`);
    };
    const killAll = async (user: string, before = '') => {
      await o.driver.run(h, ['sh', '-c', `${before}kill -9 -1 2>/dev/null; true`], { user, timeoutMs: 15_000, keepOnTimeout: true }).catch(() => undefined);
    };
    const record = (id: string, exitCode: number | null, timedOut: boolean) =>
      guard(['record', id, timedOut || exitCode === null ? 'null' : String(exitCode), timedOut ? '1' : '0']);

    // Before any hidden test runs: root removes every other shared writable path, or fails closed.
    await guard(['lockdown']);

    // 3. Hidden tests: harness (uid 10002, owns the test file) <-> host broker <-> code host (runner_app) for calls, and one `docker exec` as command_app per
    //    command. Every attempt gets a fresh harness, worker, temp dir, /tmp, and workspace.
    const freshen = async (empty: boolean) => {
      for (const u of [COMMAND_USER, RUNNER_USER]) await o.driver.run(h, ['sh', '-c', wipe(u.uid)], { user: `${u.uid}:${u.gid}`, workdir: '/', timeoutMs: 60_000, keepOnTimeout: true });
      await o.driver.copyInTar(h, empty ? emptyTar : wsTar, '/');
      await guard(empty ? ['verify-workspace', 'empty'] : ['verify-workspace']); // root: nothing still running, exactly these files, or could_not_check
    };
    const restingOnExitCodes: string[] = [];
    const inspected = new Set<string>();
    /** `failed` collects why commands of an attempt failed; `unanswered` is set when one of them gave no answer. */
    interface CommandFaults { failed: string[]; unanswered: boolean }
    const attempt = async (t: { id: string; filename: string }, limitMs: number, control: ExecControl | null, empty = false, faults: CommandFaults = { failed: [], unanswered: false }): Promise<HarnessOutcome> => {
      await freshen(empty);
      const dir = `${JUDGE_PATHS.harness}/${randomBytes(16).toString('hex')}`;
      const file = `${dir}/${t.id}.cjs`;
      await o.driver.copyInTar(
        h,
        buildTar([
          { path: dir.slice(1), type: 'dir', mode: 0o700, uid: HARNESS_USER.uid, gid: HARNESS_USER.gid },
          { path: `${dir.slice(1)}/tmp`, type: 'dir', mode: 0o700, uid: HARNESS_USER.uid, gid: HARNESS_USER.gid },
          { path: file.slice(1), type: 'file', mode: 0o400, uid: HARNESS_USER.uid, gid: HARNESS_USER.gid, data: o.suite.files.get(t.filename)! },
        ]),
        '/',
      );
      const worker = childLike(o.driver.spawnExec(h, ['node', ...NODE_FLAGS, `${JUDGE_PATHS.runtime}/worker.js`], { user: RUNNER, workdir: '/workspace', tmpdir: '/tmp' }));
      const harness = childLike(o.driver.spawnExec(h, ['node', ...NODE_FLAGS, `${JUDGE_PATHS.runtime}/harness.js`, file], { user: HARNESS, workdir: dir, tmpdir: `${dir}/tmp` }));
      const running = new Set<Promise<unknown>>();
      const exec = (r: CommandRequest): Promise<CommandOutcome> => {
        const marker = randomBytes(16).toString('hex');
        const failed = (why: string, unanswered: boolean) => {
          faults.failed.push(`command ${r.cmd.join(' ').slice(0, 80)}: ${why}`);
          if (unanswered) faults.unanswered = true;
        };
        const p = o.driver
          .run(h, ['sh', '-c', START, 'arcf', marker, ...r.cmd], { user: COMMAND, workdir: '/workspace', tmpdir: '/tmp', input: r.input, timeoutMs: Math.max(1, Math.min(r.timeoutMs, deadline - Date.now())), maxOutputBytes: MAX_COMMAND_OUTPUT, keepOnTimeout: true })
          .then(
            (x) => {
              const c = commandOutcome(x, marker, empty);
              if ('failed' in c) failed(c.failed, noAnswer(x, marker));
              return c;
            },
            (e: unknown) => {
              failed(`did not start: ${(e as Error)?.message ?? String(e)}`, true);
              throw e;
            },
          );
        running.add(p);
        const gone = () => void running.delete(p);
        p.then(gone, gone);
        return p;
      };
      const out = await pairHarness({ harness, worker, token: randomBytes(32).toString('hex'), timeoutMs: limitMs, control, exec });
      if (out.inspector) inspected.add(t.id);
      await Promise.all([killAll(RUNNER), killAll(COMMAND), killAll(HARNESS, `rm -rf ${dir}; `)]);
      // Ending the docker client does not end the process in the room, and a command that was still starting is not hit by the first kill: repeat until
      // every client has returned. verify-workspace and finalize then check the room.
      for (const giveUp = Date.now() + (o.commandGraceMs ?? 15_000); running.size > 0; ) {
        if (Date.now() > giveUp) throw new Error('a command could not be ended');
        await Promise.race([Promise.allSettled([...running]), new Promise((r) => setTimeout(r, 200))]);
        if (running.size > 0) await killAll(COMMAND);
      }
      return out;
    };
    const vacuous: string[] = []; // pass against an empty workspace too (regression suites only)
    const undecided: string[] = []; // their run against an empty workspace did not finish
    for (const t of tests) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const started = Date.now();
      const out = await attempt(t, Math.min(testTimeout, remaining), null);
      const elapsed = Date.now() - started;
      logs.push({ id: t.id, exitCode: out.harnessExit, timedOut: out.status === 'timeout', stderr: `${out.harnessStderr}\n--- worker ---\n${out.workerStderr}`.slice(-4000) });
      // Only the harness's token-bound report can pass a hidden test; exit codes can only fail it.
      await record(t.id, out.status === 'pass' ? 0 : out.status === 'assertion_failed' ? 1 : out.status === 'timeout' ? null : 2, out.status === 'timeout');
      if (out.status !== 'pass') continue;
      /** One further run of this passing test. Whatever keeps it from finishing, and any command fault, is noted in `replays`. */
      const again = async (control: ExecControl | null, empty: boolean): Promise<{ r: HarnessOutcome; finished: boolean }> => {
        const left = deadline - Date.now();
        const limitMs = Math.max(0, Math.min(testTimeout, left, Math.max(10_000, elapsed * 3)));
        const begun = Date.now();
        const note = (ended: ReplayNote['ended'], detail: string) =>
          void replays.push({ id: t.id, run: empty ? 'empty_workspace' : 'replay', exec: control?.exec ?? null, ended, detail: detail.slice(0, 500), elapsedMs: Date.now() - begun, limitMs });
        if (left <= 0) {
          note('timeout', 'the time limit of the whole run was used up');
          return { r: { ...out, status: 'timeout', category: null }, finished: false }; // fails closed
        }
        const faults: CommandFaults = { failed: [], unanswered: false };
        let r: HarnessOutcome;
        try {
          r = await attempt(t, limitMs, control, empty, faults);
        } catch (e) {
          note('fault', (e as Error).message);
          throw e;
        }
        const reported = r.status === 'pass' || (r.category !== null && TEST_FAILURES.has(r.category));
        const { failed } = faults;
        if (r.status === 'timeout') note('timeout', ['the hidden test did not finish', ...failed].join('; '));
        else if (failed.length > 0) note(failed.some((f) => f.endsWith(': timed out')) ? 'timeout' : 'fault', failed.join('; '));
        else if (!reported) note('fault', `no usable result from the harness: ${r.category ?? 'no report'}`);
        else if (!empty && control === null && r.status !== 'pass') note('not_repeated', `the unchanged replay ended as ${r.category}`);
        return { r, finished: r.status !== 'timeout' && reported && !faults.unanswered };
      };
      /** An unfinished replay is neither a pass nor evidence, however the harness ended. */
      const replayed = async (control: ExecControl | null): Promise<HarnessOutcome> => {
        const { r, finished } = await again(control, false);
        return finished ? r : { ...r, status: 'error', category: null };
      };
      // The same test against an empty workspace: a pass there owes nothing to the candidate. Only a regression suite is held to this.
      if (regression) {
        const empty = await again(null, true);
        if (empty.r.status === 'pass') { vacuous.push(t.id); continue; }
        if (!empty.finished) { undecided.push(t.id); continue; }
      }
      if (await restsOnExitCodes(out, replayed)) restingOnExitCodes.push(t.id);
    }

    // 4. The guard writes the nonce-bound verdict; only that file is parsed.
    await guard(['finalize']);
    const verdictFile = join(stage, 'verdict.json');
    await o.driver.copyOut(h, `${JUDGE_PATHS.judge}/verdict.json`, verdictFile);
    const parsed = parseVerdict({ verdictJson: readFileSync(verdictFile, 'utf8'), nonce, expected, expectedResults: tests.map((t) => ({ id: t.id, requirementId: t.requirement })) });
    if (parsed.verdict === 'pass' && inspected.size > 0) {
      return cnc('debugger_opened', 'a debugger (Node inspector) was opened during a hidden test: the judging processes may have been driven from outside');
    }
    if (parsed.verdict === 'pass') {
      // Reasons name requirement ids only (never test ids, files or output): they can reach a receipt and so the maker's brief.
      if (vacuous.length > 0) return cnc('does_not_discriminate', `suite does not discriminate: hidden tests for ${reqOf(vacuous)} also pass against an empty workspace, so they prove nothing about the candidate`);
      if (undecided.length > 0) return cnc('control_unfinished', `hidden tests for ${reqOf(undecided)} did not finish their run against an empty workspace`);
      if (restingOnExitCodes.length > 0) return cnc('rests_on_exit_codes', `hidden tests for ${reqOf(restingOnExitCodes)} rest on an exit code, an empty output, no command they run, or a side effect of a command whose exit code they check (or could not be replayed): no evidence`);
    }
    if (parsed.verdict === 'could_not_check') return finish(parsed, parsed.reason === 'not every expected test was executed' ? 'incomplete' : 'no_verdict');
    return finish(parsed);
  } catch (e) {
    return cnc('room_error', `judge room error: ${(e as Error).message}`.slice(0, 300));
  } finally {
    if (room) await o.driver.destroy(room).catch(() => undefined);
    rmSync(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** The runner_app-owned tree for the candidate's committed files: directories first (parents before children), files group-writable (commands write through the group). */
function workspaceItems(files: readonly WorkspaceFile[]): TarInput[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const out: TarInput[] = [...dirs].sort().map((d) => ({ path: `workspace/${d}`, type: 'dir', mode: 0o755 | 0o020, uid: RUNNER_USER.uid, gid: RUNNER_USER.gid }));
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    out.push({ path: `workspace/${f.path}`, type: 'file', mode: (f.executable ? 0o755 : 0o644) | 0o020, uid: RUNNER_USER.uid, gid: RUNNER_USER.gid, data: f.data });
  }
  return out;
}
