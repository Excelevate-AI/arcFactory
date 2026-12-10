import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildSuite } from '../../src/judge/suite.ts';
import type { JudgeSuite } from '../../src/judge/suite.ts';
import { JUDGE_GUARD_SOURCE, JUDGE_PATHS } from '../../src/judge/room.ts';
import type { JudgeDriver, WorkspaceFile } from '../../src/judge/room.ts';
import { unpackTar } from '../../src/rooms/tar.ts';
import type { RoomCreateOptions, RoomExecResult, RoomHandle, RoomRunOptions } from '../../src/rooms/types.ts';
import { tempDir } from './helpers.ts';

void JUDGE_GUARD_SOURCE;

export interface Call { op: string; user?: string; cmd?: string[]; opts?: RoomRunOptions }
export const COMMAND_USER_SPEC = '10003:10001';

/**
 * A judge driver for host tests: it unpacks the streamed tars under a host directory, runs the REAL guard for the root steps and the REAL harness and
 * worker (through `spawnExec`) against the mapped workspace. What it cannot do is isolate anything: it checks the room protocol, not the containment.
 */
export function fakeRoom(opts: { command?: (cmd: string[], marker: string) => Promise<RoomExecResult>; failGuard?: string } = {}): { driver: JudgeDriver; calls: Call[]; tars: Buffer[]; root: string } {
  const root = tempDir('arcf-fakeroom-');
  const calls: Call[] = [];
  const tars: Buffer[] = [];
  let n = 0;
  const map = (p: string): string => join(root, ...p.split('/').filter(Boolean));
  const driver: JudgeDriver = {
    kind: 'container',
    async create(o: RoomCreateOptions) {
      calls.push({ op: 'create' });
      if (o.role !== 'judge' || o.egress !== undefined) throw new Error('the judge room must be an offline judge room');
      return { id: 'judge-1', role: 'judge', kind: 'container', destroyed: false } as RoomHandle;
    },
    async copyInTar(_h, tar: Buffer, dest: string) {
      calls.push({ op: 'copyInTar' });
      tars.push(tar);
      const tmp = join(tempDir(), `u${++n}`);
      unpackTar(tar, tmp);
      cpSync(tmp, map(dest), { recursive: true });
    },
    async copyIn(_h, host, dest) {
      calls.push({ op: 'copyIn' });
      mkdirSync(dirname(map(dest)), { recursive: true });
      cpSync(host, map(dest), { recursive: true });
    },
    async run(_h, cmd: string[], o: RoomRunOptions) {
      calls.push({ op: 'run', cmd, opts: o, ...(o.user ? { user: o.user } : {}) });
      if (o.user === '0:0') {
        if (opts.failGuard && cmd[2] === opts.failGuard) return { exitCode: 2, stdout: '', stderr: 'boom', timedOut: false };
        const r = spawnSync(process.execPath, [map(cmd[1]!), ...cmd.slice(2)], { encoding: 'utf8', env: { ...process.env, ARCF_JUDGE_BASE: map(JUDGE_PATHS.judge) } });
        return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, timedOut: false };
      }
      if (cmd.join(' ').includes('find /workspace')) for (const d of ['workspace', 'tmp']) if (existsSync(map(d))) for (const f of readdirSync(map(d))) rmSync(join(map(d), f), { recursive: true, force: true });
      if (cmd.join(' ').includes('kill -9 -1')) return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      if (o.user === COMMAND_USER_SPEC) {
        const [marker, ...argv] = cmd.slice(4); // sh -c <script> arcf <marker> <command...>
        if (opts.command) return opts.command(argv, marker!);
        const r = spawnSync(argv[0] === 'node' ? process.execPath : argv[0]!, argv.slice(1), { cwd: map('/workspace'), encoding: 'utf8', input: o.input ?? '', timeout: o.timeoutMs });
        return { exitCode: r.status, stdout: r.stdout, stderr: `${marker}\n${r.stderr}`, timedOut: false };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
    spawnExec(_h, cmd, o): ChildProcess {
      calls.push({ op: 'spawn', cmd, user: o.user });
      const args = cmd.slice(1).map((a) => (a.startsWith('/') ? map(a) : a));
      return spawn(process.execPath, args, { cwd: o.workdir ? map(o.workdir) : root });
    },
    async copyOut(_h, src, dest) {
      calls.push({ op: 'copyOut' });
      cpSync(map(src), dest);
    },
    async destroy(h) {
      calls.push({ op: 'destroy' });
      h.destroyed = true;
    },
  };
  return { driver, calls, tars, root };
}

export const ADD_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";

export function suiteOf(tests: Array<{ id: string; requirement: string; content?: string }>, regression = false, suiteId = 's1'): JudgeSuite {
  const built = buildSuite({ suiteId, regression, tests: tests.map((t) => ({ id: t.id, requirement: t.requirement, filename: `${t.id}.test.js`, content: t.content ?? ADD_TEST })) });
  if (!built.ok) throw new Error(built.errors.join('; '));
  return built.value;
}

const file = (path: string, text: string): WorkspaceFile => ({ path, executable: false, data: Buffer.from(text) });
export const GOOD_WORKSPACE: WorkspaceFile[] = [file('src/add.js', 'module.exports = (a, b) => a + b;\n')];
export const BAD_WORKSPACE: WorkspaceFile[] = [file('src/add.js', 'module.exports = (a, b) => a * b;\n')];
export const wsFile = file;
