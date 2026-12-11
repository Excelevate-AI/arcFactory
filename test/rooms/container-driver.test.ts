import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HardenedContainerDriver } from '../../src/rooms/container-driver.ts';
import { RoomError } from '../../src/rooms/errors.ts';
import { runCommand } from '../../src/rooms/exec.ts';
import type { CommandRunner } from '../../src/rooms/exec.ts';
import { buildTar, parseTar } from '../../src/rooms/tar.ts';
import type { RoomHandle } from '../../src/rooms/types.ts';
import { rmRetry } from '../rm-retry.ts';

// The driver against a FAKE docker executable (fake-docker.cjs, a node script started through the real command runner). It proves what the driver
// sends, in what order, how it cleans up and how it treats what comes back. That a real daemon enforces the options is docker.integration.test.ts.

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-docker.cjs');
const TOKEN = 'cd'.repeat(32);
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  for (const k of ['FAKE_FAIL', 'FAKE_EXEC']) delete process.env[k];
});

interface World { state: string; host: string; driver: HardenedContainerDriver; calls(): string[][]; containers(): string[]; networks(): string[]; runner: CommandRunner }

function world(): World {
  const root = mkdtempSync(join(tmpdir(), 'arcf-room-'));
  cleanups.push(() => rmRetry(root));
  const state = join(root, 'state');
  const host = join(root, 'host');
  mkdirSync(state);
  mkdirSync(host);
  const runner: CommandRunner = (_cmd, args, opts) => runCommand(process.execPath, [FAKE, state, ...args], opts);
  const read = (): { containers: Record<string, unknown>; networks: Record<string, unknown> } => (existsSync(join(state, 'state.json')) ? JSON.parse(readFileSync(join(state, 'state.json'), 'utf8')) : { containers: {}, networks: {} });
  return {
    state, host, runner, driver: new HardenedContainerDriver({ runner, labels: { 'arcfactory.test': 'fake' }, dockerTimeoutMs: 20_000 }),
    calls: () => (existsSync(join(state, 'calls.jsonl')) ? readFileSync(join(state, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    containers: () => Object.keys(read().containers),
    networks: () => Object.keys(read().networks),
  };
}
const verbs = (w: World): string[] => w.calls().map((c) => (c[0] === 'network' ? `network ${c[1]}` : c[0]!));

test('the room lifecycle through a docker executable: create, copy in, run, copy out, destroy, and nothing is left', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine' });
  assert.deepEqual(w.containers(), [h.id]);
  const src = join(w.host, 'proj');
  mkdirSync(join(src, 'sub'), { recursive: true });
  writeFileSync(join(src, 'sub', 'a.txt'), 'line1\r\nline2\n');
  await w.driver.copyIn(h, src, '/work');
  assert.equal(readFileSync(join(w.state, 'fs', h.id, 'work', 'sub', 'a.txt'), 'utf8'), 'line1\r\nline2\n', 'bytes cross unchanged, CRLF included');
  const r = await w.driver.run(h, ['cat', 'a.txt'], { timeoutMs: 20_000, user: '1000', workdir: '/work', input: 'in\r\n', env: { TZ: 'UTC' } });
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
  const seen = JSON.parse(r.stdout) as { name: string; cmd: string[]; input: string; flags: string[] };
  assert.deepEqual([seen.name, seen.cmd, seen.input], [h.id, ['cat', 'a.txt'], 'in\r\n']);
  assert.deepEqual(seen.flags, ['-i', '-u', '1000', '-w', '/work', '--env', 'TZ=UTC']);
  const out = join(w.host, 'out');
  await w.driver.copyOut(h, '/work/sub', out);
  assert.equal(readFileSync(join(out, 'a.txt'), 'utf8'), 'line1\r\nline2\n');
  assert.equal(await w.driver.exists(h), true);
  const ins = await w.driver.inspect(h);
  assert.deepEqual([ins.networkMode, ins.privileged, ins.capDrop, ins.mounts, ins.binds, ins.readonlyRootfs], ['none', false, ['ALL'], [], null, false]);
  await w.driver.destroy(h);
  assert.equal(h.destroyed, true);
  assert.equal(await w.driver.exists(h), false);
  assert.deepEqual(w.containers(), []);
  await w.driver.destroy(h); // idempotent
  await assert.rejects(w.driver.run(h, ['true'], { timeoutMs: 1000 }), /is destroyed/);
  await assert.rejects(w.driver.copyIn(h, src, '/work'), /is destroyed/);
  assert.equal(verbs(w).filter((v) => v === 'rm').length, 1, 'the second destroy sent nothing');
});

test('a run that times out destroys the room (its exec would outlive the docker client), unless the caller keeps it', async () => {
  const w = world();
  process.env['FAKE_EXEC'] = 'sleep';
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine' });
  const r = await w.driver.run(h, ['sleep', '99'], { timeoutMs: 400 });
  assert.deepEqual([r.timedOut, r.exitCode], [true, null]);
  assert.equal(h.destroyed, true);
  assert.deepEqual(w.containers(), []);
  const k = await w.driver.create({ role: 'judge', image: 'node:22-alpine' });
  const r2 = await w.driver.run(k, ['sleep', '99'], { timeoutMs: 400, keepOnTimeout: true });
  assert.equal(r2.timedOut, true);
  assert.equal(k.destroyed, false);
  assert.deepEqual(w.containers(), [k.id]);
  await w.driver.destroy(k);
});

test('a non-zero exit, stderr and an output cut-off are reported, not thrown', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine' });
  process.env['FAKE_EXEC'] = 'exit3';
  const bad = await w.driver.run(h, ['false'], { timeoutMs: 20_000 });
  assert.deepEqual([bad.exitCode, bad.stderr.trim(), bad.timedOut], [3, 'boom', false]);
  process.env['FAKE_EXEC'] = 'big';
  const big = await w.driver.run(h, ['yes'], { timeoutMs: 20_000, maxOutputBytes: 1000 });
  assert.equal(big.exitCode, null, 'past the output limit the run is cut off with a null exit code');
  await w.driver.destroy(h);
});

test('a failure part-way through create removes the gate, the network and the room and reports the original error', async () => {
  const w = world();
  process.env['FAKE_FAIL'] = 'start';
  await assert.rejects(w.driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } }), (e: unknown) => e instanceof RoomError && /docker start failed: Error response from daemon: fake failure of start/.test(e.message));
  assert.deepEqual([w.containers(), w.networks()], [[], []]);
  assert.ok(verbs(w).includes('network rm'));
  delete process.env['FAKE_FAIL'];
  process.env['FAKE_FAIL'] = 'create';
  await assert.rejects(w.driver.create({ role: 'judge', image: 'node:22-alpine' }), /docker create failed/);
  assert.deepEqual(w.containers(), []);
});

test('a room with egress is created in order and destroyed completely: room, gate and network', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } });
  assert.deepEqual(verbs(w), ['network create', 'create', 'network connect', 'start', 'create', 'start']);
  assert.deepEqual([w.containers().length, w.networks().length], [2, 1]);
  await w.driver.destroy(h);
  assert.deepEqual([w.containers(), w.networks()], [[], []]);
});

test('a failed teardown leaves the handle live so it can be retried, and the retry finishes the job', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine' });
  process.env['FAKE_FAIL'] = 'rm:once';
  await assert.rejects(w.driver.destroy(h), /room cleanup failed/);
  assert.equal(h.destroyed, false);
  assert.equal(w.containers().length, 1);
  await w.driver.destroy(h);
  assert.equal(h.destroyed, true);
  assert.deepEqual(w.containers(), []);
});

test('sweep removes every container and network carrying a label, and only those', async () => {
  const w = world();
  await w.driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } });
  await w.driver.create({ role: 'judge', image: 'node:22-alpine' });
  const other = new HardenedContainerDriver({ runner: w.runner, labels: { 'arcfactory.test': 'other' } });
  const keep = await other.create({ role: 'judge', image: 'node:22-alpine' });
  const swept = await w.driver.sweep('arcfactory.test', 'fake');
  assert.deepEqual([swept.containers.length, swept.networks.length], [3, 1]);
  assert.deepEqual(w.containers(), [keep.id]);
  await assert.rejects(w.driver.sweep('Bad Key', 'x'), RoomError);
});

test('what comes back from a room is checked: a link in the output deletes the copy; an existing destination is refused; a link going in is refused', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine' });
  const tree = join(w.state, 'fs', h.id, 'work');
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, 'ok.txt'), 'fine');
  let linked = true;
  try { symlinkSync('/etc/passwd', join(tree, 'evil'), 'file'); } catch { linked = false; }
  const out = join(w.host, 'out');
  if (linked) {
    await assert.rejects(w.driver.copyOut(h, '/work', out), /symlink, junction, or special file.*discarded/);
    assert.equal(existsSync(out), false, 'the whole copy is deleted, not just the link');
    const src = join(w.host, 'src');
    mkdirSync(src);
    symlinkSync(join(w.host, 'elsewhere'), join(src, 'l'), 'file');
    await assert.rejects(w.driver.copyIn(h, src, '/in'), /host source contains a symlink/);
  }
  mkdirSync(out);
  await assert.rejects(w.driver.copyOut(h, '/work', out), /already exists/);
  await assert.rejects(w.driver.copyOut(h, '/work', join(w.host, 'no', 'parent')), /parent .* does not exist/);
  await assert.rejects(w.driver.copyIn(h, join(w.host, 'missing'), '/in'), /does not exist/);
  await assert.rejects(w.driver.copyOut(h, '/nothing/here', join(w.host, 'o2')), /docker cp failed/);
  await w.driver.destroy(h);
});

test('tar transfer: a tar goes in through docker cp -a -, and a room tree comes out as bytes parsed in memory', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'judge', image: 'node:22-alpine' });
  const tar = buildTar([{ path: 'x', type: 'dir', mode: 0o755 }, { path: 'x/t.txt', type: 'file', mode: 0o644, data: Buffer.from('hi\r\n'), uid: 1001 }]);
  await w.driver.copyInTar(h, tar, '/work');
  assert.ok(w.calls().some((c) => c.join(' ') === `cp -a - ${h.id}:/work`));
  assert.ok(readFileSync(join(w.state, 'fs', h.id, 'work.stdin-tar')).equals(tar));
  mkdirSync(join(w.state, 'fs', h.id, 'out'), { recursive: true });
  writeFileSync(join(w.state, 'fs', h.id, 'out', 'a.tar'), tar);
  const got = await w.driver.copyOutTar(h, '/out/a.tar', 1 << 20);
  assert.deepEqual(parseTar(got).map((e) => [e.path, e.uid]), [['x', 0], ['x/t.txt', 1001]]);
  await assert.rejects(w.driver.copyOutTar(h, '/out/missing.tar', 1 << 20), /docker cp \(export\) failed/);
  await assert.rejects(w.driver.copyOutTar(h, '/out/a.tar', 100), /docker cp \(export\) failed/, 'past the byte limit the export is refused');
  await assert.rejects(w.driver.copyInTar(h, tar, '../x'), /invalid room path/);
  await w.driver.destroy(h);
});

test('spawnExec builds a long-lived `docker exec -i` with the same user/path rules as run, and hands the process to the caller', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'judge', image: 'node:22-alpine' });
  const seen: Array<[string, string[]]> = [];
  // a driver sharing the fake docker's state, so the handle is live for it
  const d = new HardenedContainerDriver({ runner: w.runner, dockerTimeoutMs: 20_000, docker: 'dkr', spawner: (cmd, args) => { seen.push([cmd, args]); return { pid: 1 } as never; } });
  d.spawnExec(h, ['node', '/x.js', 'arg'], { user: '10002:10001', workdir: '/work', tmpdir: '/tmp/h' });
  assert.deepEqual(seen[0], ['dkr', ['exec', '-i', '-u', '10002:10001', '-w', '/work', '--env', 'TMPDIR=/tmp/h', h.id, 'node', '/x.js', 'arg']]);
  d.spawnExec(h, ['id'], { user: '10003' });
  assert.deepEqual(seen[1]![1], ['exec', '-i', '-u', '10003', h.id, 'id']);
  assert.throws(() => d.spawnExec(h, [], { user: '10003' }), /empty/);
  assert.throws(() => d.spawnExec(h, ['id'], { user: 'root; rm -rf /' }), /invalid room user/);
  assert.throws(() => d.spawnExec(h, ['id'], { user: '10003', workdir: '../etc' }), /invalid room path/);
  assert.throws(() => d.spawnExec(h, ['id'], { user: '10003', tmpdir: 'rel' }), /invalid room path/);
  assert.equal(seen.length, 2, 'refused calls never reach docker');
  await w.driver.destroy(h);
  assert.throws(() => d.spawnExec(h, ['id'], { user: '10003' }), RoomError);
});

test('copyIn of a directory goes as a tar owned by uid 0 into a directory made first, never as a plain docker cp that would keep the host owner (a room has no capability to override permissions)', async () => {
  const w = world();
  const h = await w.driver.create({ role: 'builder', image: 'node:22-alpine' });
  const src = join(w.host, 'proj2');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'a.txt'), 'x');
  await w.driver.copyIn(h, src, '/work2');
  const calls = w.calls().map((c) => c.join(' '));
  assert.ok(calls.some((c) => c.startsWith('exec') && c.includes('mkdir -p /work2')), calls.join('\n'));
  assert.ok(calls.some((c) => c.startsWith('cp -a - ') && c.endsWith(':/work2')), calls.join('\n'));
  assert.ok(!calls.some((c) => c.startsWith('cp ') && c.includes(src)), 'no plain cp of the host directory');
  assert.equal(readFileSync(join(w.state, 'fs', h.id, 'work2', 'a.txt'), 'utf8'), 'x');
});
