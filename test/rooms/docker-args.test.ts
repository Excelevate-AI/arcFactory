import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoForbiddenDockerArgs, assertRoomHardened, limitFlags } from '../../src/rooms/docker-args.ts';
import { gateCreateArgs, relayScript, EGRESS_ALIAS } from '../../src/rooms/egress-gate.ts';
import { HardenedContainerDriver } from '../../src/rooms/container-driver.ts';
import { RoomError } from '../../src/rooms/errors.ts';
import { validateRoomEnv } from '../../src/rooms/types.ts';
import type { CommandRunner } from '../../src/rooms/exec.ts';

// The exact docker options the driver builds, and what it refuses. No docker is run: a recording runner stands in for it.

const TOKEN = 'ab'.repeat(32);

function recorder(): { runner: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: CommandRunner = async (_cmd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
  return { runner, calls };
}
const first = (calls: string[][], verb: string): string[] => {
  const c = calls.find((a) => a[0] === verb);
  assert.ok(c, `no docker ${verb} call in ${JSON.stringify(calls)}`);
  return c;
};
const roomCreate = (calls: string[][]): string[] => calls.find((a) => a[0] === 'create' && !a.includes('arcfactory.role=egress-gate'))!;
const gateCreate = (calls: string[][]): string[] => calls.find((a) => a[0] === 'create' && a.includes('arcfactory.role=egress-gate'))!;
const refused = async (p: Promise<unknown>, re: RegExp): Promise<void> => assert.rejects(p, (e: unknown) => e instanceof RoomError && re.test(e.message));

test('an offline room: cap-drop ALL, no-new-privileges, pids and memory limits, swap pinned, network none, pull never, no mount of any kind', async () => {
  const { runner, calls } = recorder();
  const driver = new HardenedContainerDriver({ runner });
  const h = await driver.create({ role: 'builder', image: 'node:22-alpine' });
  const args = roomCreate(calls);
  for (const flag of ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g', '--memory-swap=2g', '--cpus=2', '--network=none']) assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(args.indexOf('--pull'), args.indexOf('--pull') + 2), ['--pull', 'never']);
  assert.deepEqual(args.slice(-4), ['--entrypoint', 'sleep', 'node:22-alpine', 'infinity']);
  for (const bad of ['-v', '--volume', '--mount', '--volumes-from', '--privileged', '--cap-add', '-p', '--publish', '--device', '--env-file', '--pid=host', '--network=host', '--network=bridge']) assert.ok(!args.includes(bad), bad);
  assert.ok(!args.join(' ').includes('docker.sock'));
  assert.equal(args.filter((a) => a === '--network' || a.startsWith('--network=')).length, 1);
  assert.deepEqual(calls.map((c) => c[0]), ['create', 'start'], 'an offline room is one container: no network, no gate');
  assert.equal(h.network, undefined);
  assert.equal(h.gate, undefined);
  assert.equal(h.kind, 'container');
});

test('limits are configurable but checked; a bad limit never reaches docker', async () => {
  assert.deepEqual(limitFlags({ memory: '512m', pids: 64, cpus: '0.5' }), ['--pids-limit=64', '--memory=512m', '--memory-swap=512m', '--cpus=0.5']);
  for (const bad of [{ memory: '2 g' }, { memory: '0g' }, { memory: '-1g' }, { pids: 0 }, { pids: 1.5 }, { pids: 1e9 }, { cpus: '0' }, { cpus: '2;rm' }]) {
    assert.throws(() => limitFlags(bad), RoomError, JSON.stringify(bad));
  }
  const { runner, calls } = recorder();
  await refused(new HardenedContainerDriver({ runner }).create({ role: 'builder', image: 'node:22-alpine', limits: { memory: 'lots' } }), /memory limit/);
  assert.equal(calls.length, 0);
});

test('a room with egress joins only its own internal network; the gate is read-only, capless and mounts nothing; the room never sees the real key', async () => {
  const { runner, calls } = recorder();
  const driver = new HardenedContainerDriver({ runner, labels: { 'arcfactory.run': 'r1' } });
  const h = await driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4321, token: TOKEN } });
  const verbs = calls.map((c) => (c[0] === 'network' ? `network ${c[1]}` : c[0]));
  assert.deepEqual(verbs, ['network create', 'create', 'network connect', 'start', 'create', 'start']);
  assert.equal(calls[3]![1], h.gate, 'the gate starts before the room is created');
  assert.equal(calls[5]![1], h.id);
  const net = first(calls, 'network');
  assert.ok(net.includes('--internal'), 'the room network is internal: no route out');
  assert.ok(net.includes('arcfactory.run=r1'));
  const room = roomCreate(calls);
  assert.ok(room.includes(`--network=${h.network}`));
  assert.ok(!room.includes('--network=none') && !room.includes('--network=bridge'));
  assert.ok(room.includes('--cap-drop=ALL') && room.includes('--security-opt=no-new-privileges'));
  const gate = gateCreate(calls);
  for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=128m', '--network=bridge', '--add-host=host.docker.internal:host-gateway']) assert.ok(gate.includes(flag), flag);
  assert.deepEqual(gate.slice(gate.indexOf('--user'), gate.indexOf('--user') + 2), ['--user', 'node']);
  for (const a of [gate, room]) for (const bad of ['-v', '--volume', '--mount', '--privileged']) assert.ok(!a.includes(bad), bad);
  const connect = calls.find((c) => c[0] === 'network' && c[1] === 'connect')!;
  assert.deepEqual(connect.slice(2, 4), ['--alias', EGRESS_ALIAS]);
  const env = Object.fromEntries(room.flatMap((a, i) => (a === '--env' ? [room[i + 1]!.split(/=(.*)/s).slice(0, 2) as [string, string]] : [])));
  assert.equal(env['ANTHROPIC_AUTH_TOKEN'], TOKEN);
  assert.equal(env['ANTHROPIC_BASE_URL'], `http://${EGRESS_ALIAS}:3128`);
  assert.match(env['HTTPS_PROXY']!, new RegExp(`^http://af:${TOKEN}@${EGRESS_ALIAS}:3128$`));
  assert.ok(!Object.keys(env).some((k) => /KEY|SECRET/.test(k) && k !== 'ANTHROPIC_AUTH_TOKEN'), 'no key-like variable beyond the session token');
});

test('refusals: a judge room never gets egress; bad image, role-less env, bad egress settings; nothing is sent to docker', async () => {
  const { runner, calls } = recorder();
  const d = new HardenedContainerDriver({ runner });
  await refused(d.create({ role: 'judge', image: 'node:22-alpine', egress: { proxyPort: 1, token: TOKEN } }), /judge rooms are offline/);
  for (const image of ['', '-v/x:/y', 'Node:22', 'a b', 'img;rm', '--privileged', 'x:\n1']) await refused(d.create({ role: 'builder', image }), /invalid image/);
  await refused(d.create({ role: 'builder', image: 'node:22-alpine', env: { HTTPS_PROXY: 'http://evil' } }), /not allowlisted/);
  await refused(d.create({ role: 'builder', image: 'node:22-alpine', env: { ANTHROPIC_API_KEY: 'sk-x' } }), /not allowlisted/);
  await refused(d.create({ role: 'builder', image: 'node:22-alpine', env: { TZ: 'a\nb' } }), /invalid value/);
  for (const egress of [{ proxyPort: 0, token: TOKEN }, { proxyPort: 70000, token: TOKEN }, { proxyPort: 1.5, token: TOKEN }, { proxyPort: 80, token: 'short' }, { proxyPort: 80, token: 'AB'.repeat(32) }]) {
    await refused(d.create({ role: 'builder', image: 'node:22-alpine', egress }), /invalid egress/);
  }
  assert.equal(calls.length, 0);
  assert.throws(() => new HardenedContainerDriver({ runner, labels: { 'Bad Key': 'x' } }), RoomError);
  assert.throws(() => new HardenedContainerDriver({ runner, labels: { ok: 'a b' } }), RoomError);
  assert.throws(() => new HardenedContainerDriver({ runner, gateImage: 'Evil Image' }), RoomError);
});

test('run, copy and path refusals: unsafe room paths, users, env and empty commands are refused before docker is called', async () => {
  const { runner, calls } = recorder();
  const d = new HardenedContainerDriver({ runner });
  const h = await d.create({ role: 'builder', image: 'node:22-alpine' });
  calls.length = 0;
  for (const p of ['relative/path', '/a/../b', '/a b', '/a:b', '//x', '/a\\b', '']) {
    await refused(d.copyIn(h, process.cwd(), p), /invalid room path/);
    await refused(d.copyOut(h, p, process.cwd() + '-nope'), /invalid room path/);
    await refused(d.run(h, ['true'], { timeoutMs: 1000, workdir: p }), /invalid room path/);
  }
  await refused(d.run(h, ['true'], { timeoutMs: 1000, user: 'root; rm' }), /invalid room user/);
  await refused(d.run(h, ['true'], { timeoutMs: 1000, env: { PATH: '/x' } }), /not allowlisted/);
  await refused(d.run(h, [], { timeoutMs: 1000 }), /empty/);
  assert.equal(calls.length, 0);
});

test('a room command may contain docker-looking flags: only the option list is checked, never the command', async () => {
  const { runner, calls } = recorder();
  const d = new HardenedContainerDriver({ runner });
  const h = await d.create({ role: 'builder', image: 'node:22-alpine' });
  calls.length = 0;
  await d.run(h, ['node', '-v', '-p', '1', '--mount', '-e', 'x'], { timeoutMs: 1000, user: '1000:1000', workdir: '/work', tmpdir: '/work/tmp', env: { TZ: 'UTC' } });
  const exec = first(calls, 'exec');
  assert.deepEqual(exec, ['exec', '-i', '-u', '1000:1000', '-w', '/work', '--env', 'TZ=UTC', '--env', 'TMPDIR=/work/tmp', h.id, 'node', '-v', '-p', '1', '--mount', '-e', 'x']);
});

test('assertNoForbiddenDockerArgs refuses mounts, devices, privilege, host namespaces, unconfined profiles, SSH agent and the docker socket, in every spelling', () => {
  const bad: string[][] = [
    ['-v', '/:/host'], ['-v/:/host'], ['--volume=/:/host'], ['--volume', '/:/host'], ['--mount', 'type=bind,src=/,dst=/h'], ['--mount=type=bind,src=/,dst=/h'],
    ['--volumes-from', 'other'], ['--device', '/dev/kvm'], ['--privileged'], ['--privileged=true'], ['--cap-add', 'SYS_ADMIN'], ['--cap-add=ALL'],
    ['-p', '80:80'], ['-p80:80'], ['--publish', '80'], ['-P'], ['--env-file', '/x'], ['--env-file=/x'],
    ['--network=host'], ['--network', 'host'], ['--net=host'], ['--network=container:abc'], ['--pid=host'], ['--ipc', 'host'], ['--uts=host'], ['--userns=host'], ['--cgroupns=host'],
    ['--security-opt=seccomp=unconfined'], ['--security-opt', 'apparmor=unconfined'], ['--security-opt=no-new-privileges=false'], ['--security-opt=label=disable'],
    ['--env', 'SSH_AUTH_SOCK=/s'], ['-e', 'SSH_AUTH_SOCK'], ['-eSSH_AUTH_SOCK=/s'],
    ['--env', 'DOCKER_HOST=unix:///var/run/docker.sock'], ['--entrypoint', '/var/run/docker.sock'],
  ];
  for (const a of bad) assert.throws(() => assertNoForbiddenDockerArgs(a), RoomError, a.join(' '));
  assert.doesNotThrow(() => assertNoForbiddenDockerArgs(['create', '--network=none', '--network', 'af-x-net', '--cap-drop=ALL', '--env', 'TZ=UTC']));
});

test('assertRoomHardened refuses a room whose options lack any control, or whose network is not none or its own', () => {
  const ok = ['create', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g', '--memory-swap=2g', '--network=none', 'img'];
  assert.doesNotThrow(() => assertRoomHardened(ok));
  assert.doesNotThrow(() => assertRoomHardened(ok.map((a) => (a === '--network=none' ? '--network=af-b-net' : a))));
  const without = (re: RegExp): string[] => ok.filter((a) => !re.test(a));
  for (const re of [/cap-drop/, /no-new-privileges/, /pids-limit/, /^--memory=/, /memory-swap/, /^--network/]) assert.throws(() => assertRoomHardened(without(re)), RoomError, String(re));
  for (const net of ['host', 'bridge', 'default', 'container:x', '']) assert.throws(() => assertRoomHardened(ok.map((a) => (a === '--network=none' ? `--network=${net}` : a))), RoomError, net);
  assert.throws(() => assertRoomHardened([...ok, '--network=none']), RoomError, 'two --network flags');
  assert.throws(() => assertRoomHardened([...ok, '--privileged']), RoomError);
});

test('the gate options and relay are checked: the relay can only forward to the proxy port, a bad host or port is refused', () => {
  const g = gateCreateArgs({ name: 'g', labels: ['--label', 'arcfactory.managed=true'], image: 'node:22-alpine', proxyPort: 4000 });
  assert.doesNotThrow(() => assertNoForbiddenDockerArgs(g));
  assert.ok(g.includes('--read-only') && g.includes('--cap-drop=ALL'));
  assert.match(g.at(-1)!, /n\.connect\(4000,'host\.docker\.internal'\)/);
  assert.match(relayScript(1234, 'host.example'), /n\.connect\(1234,'host\.example'\)/);
  for (const port of [0, 65536, 1.5, NaN]) assert.throws(() => relayScript(port), RoomError);
  for (const host of ["x');process.exit(1);('", 'a b', '', "a'b", 'a;b']) assert.throws(() => relayScript(80, host), RoomError, host);
});

test('validateRoomEnv keeps only allowlisted, single-line, bounded values', () => {
  assert.deepEqual(validateRoomEnv({ TZ: 'UTC', CI: '1', ARCFACTORY_TASK_ID: 't1' }), { TZ: 'UTC', CI: '1', ARCFACTORY_TASK_ID: 't1' });
  assert.deepEqual(validateRoomEnv(), {});
  assert.throws(() => validateRoomEnv({ LD_PRELOAD: '/x' }), RoomError);
  assert.throws(() => validateRoomEnv({ TZ: 'a\r\nb' }), RoomError);
  assert.throws(() => validateRoomEnv({ TZ: 'a\0b' }), RoomError);
  assert.throws(() => validateRoomEnv({ TZ: 'x'.repeat(4097) }), RoomError);
});
