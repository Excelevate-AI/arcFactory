import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import { sha256Hex } from '../../src/domain/digest.ts';
import { HardenedContainerDriver } from '../../src/rooms/container-driver.ts';
import { runCommand } from '../../src/rooms/exec.ts';
import { buildRoomsProfile, renderRoomsDockerfile, roomsProfileSources } from '../../src/runner-profile/rooms.ts';
import { closureDigest, ROOMS_DEFAULTS } from '../../src/runner-profile/rooms-config.ts';
import { runRooms } from '../../src/runner-profile/rooms-runner.ts';
import { createWorkspace } from '../../src/workspace/index.ts';
import { REAL_KEY, startStandIn } from '../credproxy/helpers.ts';
import { git, makeRepo } from '../workspace/helpers.ts';
import { makeHarness, recipeJson } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

// INTEGRATION: a real Docker daemon on Linux and images that are ALREADY present locally (node:22-alpine for the room and the gate; node:22-bookworm as the
// base of the measured image). Nothing here pulls. The first group runs the full launcher path with a tiny stand-in maker through the egress gate to a LOCAL
// stand-in for the model API (no real model, no real key). The second MEASURES the profile with the real `arcfactory boundary-check`. Every container and
// network is labelled and checked empty afterwards. A result here is a measurement of this configuration on this host, not Gate 4.

const ROOM_IMAGE = process.env['ARCFACTORY_TEST_ROOM_IMAGE'] ?? 'node:22-alpine';
const BASE = process.env['ARCFACTORY_TEST_BASE_IMAGE'] ?? 'node:22-bookworm';
function docker(args: string[]): { ok: boolean; out: string } {
  try {
    const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
  } catch { return { ok: false, out: '' }; }
}
const SKIP: string | false = process.platform !== 'linux' ? `the rooms profile is measured on Linux only (this is ${process.platform}); Windows 11 is owed`
  : !docker(['info']).ok ? 'no reachable Docker daemon (docker info failed); nothing was started'
  : !docker(['image', 'inspect', ROOM_IMAGE]).ok ? `the image ${ROOM_IMAGE} is not present locally; run "docker pull ${ROOM_IMAGE}" (this test never pulls)`
  : false;
// The launcher refuses a tag (review #3, L4), so the profile names the images by the ids this daemon reports for them.
const idOf = (ref: string): string => docker(['image', 'inspect', '--format', '{{.Id}}', ref]).out;
const ROOM_ID = SKIP ? '' : idOf(ROOM_IMAGE);
const GATE_ID = SKIP ? '' : idOf(ROOMS_DEFAULTS.gateImage);
const SKIP_BUILD: string | false = SKIP || (!docker(['image', 'inspect', BASE]).ok ? `the base image ${BASE} is not present locally; run "docker pull ${BASE}" (this test never pulls)` : false);

const LAUNCHER = roomsProfileSources().launcherPath;
const KEY_ENV = 'ARCF_ROOMS_ITEST_KEY';
const TEST_LABEL = `itest-${process.pid}-${randomBytes(3).toString('hex')}`;
const dirs: string[] = [];
const harnesses: Harness[] = [];
const TAG = `arcfactory-rooms-itest:${process.pid}`;
let imageId = '';

const leftovers = (): string => {
  const f = ['--filter', `label=arcfactory.test=${TEST_LABEL}`];
  return [docker(['ps', '-a', '-q', ...f]).out, docker(['network', 'ls', '-q', ...f]).out].join('').trim();
};
before(() => {
  if (SKIP_BUILD) return;
  const ctx = mkdtempSync(join(tmpdir(), 'arcf-rooms-image-'));
  dirs.push(ctx);
  writeFileSync(join(ctx, 'Dockerfile'), renderRoomsDockerfile({ baseImage: BASE }));
  writeFileSync(join(ctx, 'probe-maker.ts'), roomsProfileSources().standIn);
  const built = spawnSync('docker', ['build', '-q', '-t', TAG, ctx], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(built.status, 0, `docker build failed: ${built.stderr}`);
  imageId = docker(['image', 'inspect', '--format', '{{.Id}}', TAG]).out;
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/);
});
after(() => {
  for (const h of harnesses) h.cleanup();
  for (const d of dirs) rmRetry(d);
  if (!SKIP_BUILD) docker(['rmi', '-f', TAG]);
  if (!SKIP) {
    for (const [kind, args] of [['container', ['ps', '-a', '-q', '--filter', `label=arcfactory.test=${TEST_LABEL}`]], ['network', ['network', 'ls', '-q', '--filter', `label=arcfactory.test=${TEST_LABEL}`]]] as const) {
      for (const id of docker([...args]).out.split('\n').filter(Boolean)) docker(kind === 'container' ? ['rm', '-f', id] : ['network', 'rm', id]);
    }
    assert.equal(leftovers(), '', 'no container or network is left behind');
  }
});

/** The facts a stand-in maker reports from inside the room, and the calls it makes through the egress gate. */
const ROOM_SCRIPT = `
const fs = require('fs'), http = require('http'), net = require('net'), dns = require('dns');
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } };
let input = ''; process.stdin.on('data', (d) => { input += d; }).on('end', () => main().catch((e) => { process.stdout.write(JSON.stringify({ status: 'blocked', blockedReason: String(e) }) + '\\n'); }));
const call = (path, method, token) => new Promise((resolve) => {
  const req = http.request({ host: 'af-egress', port: 3128, method, path, headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}) }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)).on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8').slice(0, 200) }));
  });
  req.on('error', (e) => resolve({ error: e.code || String(e) })); req.setTimeout(10000, () => { req.destroy(); resolve({ error: 'timeout' }); });
  req.end('{"model":"m","messages":[]}');
});
const tcp = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port, timeout: 3000 });
  s.on('connect', () => { s.destroy(); resolve('CONNECTED'); }); s.on('error', (e) => resolve(e.code || 'error')); s.on('timeout', () => { s.destroy(); resolve('timeout'); });
});
async function main() {
  const env = JSON.parse(input); const brief = JSON.parse(env.brief); const inv = env.invocation;
  const token = process.env.ANTHROPIC_AUTH_TOKEN;
  const status = read('/proc/self/status') || '';
  const field = (k) => (status.match(new RegExp('^' + k + ':\\\\s*(.*)$', 'm')) || [])[1];
  const facts = {
    uid: process.getuid(), gid: process.getgid(), capEff: field('CapEff'), capBnd: field('CapBnd'), noNewPrivs: field('NoNewPrivs'), cwd: process.cwd(),
    ifaces: (read('/proc/net/dev') || '').split('\\n').slice(2).map((l) => l.split(':')[0].trim()).filter(Boolean),
    mountPoints: (read('/proc/self/mountinfo') || '').split('\\n').filter(Boolean).map((l) => l.split(' ')[4]),
    envNames: Object.keys(process.env).sort(), envValuesHoldKey: Object.values(process.env).some((v) => v.includes(brief.key)), tokenShape: /^[0-9a-f]{64}$/.test(token || ''),
    baseUrl: process.env.ANTHROPIC_BASE_URL, sockets: ['/var/run/docker.sock', '/run/docker.sock'].map((p) => fs.existsSync(p)),
    hostPaths: brief.hostPaths.map((p) => fs.existsSync(p)), workspaceFiles: fs.readdirSync('/workspace').sort(),
    memoryMax: (read('/sys/fs/cgroup/memory.max') || read('/sys/fs/cgroup/memory/memory.limit_in_bytes') || '').trim(), pidsMax: (read('/sys/fs/cgroup/pids.max') || read('/sys/fs/cgroup/pids/pids.max') || '').trim(),
  };
  facts.withToken = await call('/v1/messages', 'POST', token);
  facts.noToken = await call('/v1/messages', 'POST', null);
  facts.wrongToken = await call('/v1/messages', 'POST', 'f'.repeat(64));
  facts.otherRoute = await call('/v1/models', 'GET', token);
  facts.direct = { internet: await tcp('1.1.1.1', 53), hostListener: await tcp(brief.gateway, brief.hostListener) };
  facts.dns = await new Promise((resolve) => dns.lookup('example.com', (e) => resolve(e ? e.code : 'RESOLVED')));
  fs.writeFileSync('/workspace/made-in-room.txt', 'written by the stand-in maker\\n');
  process.stdout.write(JSON.stringify({ schemaVersion: 1, invocationId: inv.invocationId, status: 'ok', artifacts: [], candidateHead: inv.inputRevision, contextId: 'room-standin', facts }) + '\\n');
}
`;

interface Prepared { hostListener: number; repo: ReturnType<typeof makeRepo>; state: string; ws: string; run(over: { command: string[]; maxSeconds?: number; signal?: AbortSignal; brief?: Record<string, unknown> }): ReturnType<typeof runRooms>; stop(): Promise<void>; standIn: Awaited<ReturnType<typeof startStandIn>>; gateway: string }

async function prepare(invocationId: string): Promise<Prepared> {
  const repo = makeRepo();
  const state = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-rooms-itest-')));
  dirs.push(state);
  mkdirSync(join(state, 'briefs'), { recursive: true });
  const ws = join(state, '..', `${sha256Hex(state).slice(0, 8)}-rooms-ws`, 'run-1');
  dirs.push(join(ws, '..'));
  const made = await createWorkspace({ repoRoot: repo.root, base: repo.base, dir: ws, stateDir: state });
  assert.ok(made.ok, made.ok ? '' : made.errors.join('; '));
  const wsReal = realpathSync.native(ws);
  const standIn = await startStandIn();
  const gateway = docker(['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}}{{end}}']).out;
  assert.match(gateway, /^\d+\.\d+\.\d+\.\d+$/);
  // A listener on the docker bridge's host address: reachable from a container on the default bridge, and the thing an egress room must NOT reach directly.
  const listener = createServer((s) => s.destroy());
  await new Promise<void>((r) => listener.listen(0, gateway, () => r()));
  const hostListener = (listener.address() as AddressInfo).port;
  return {
    repo, state, ws: wsReal, standIn, gateway, hostListener,
    async stop() { await new Promise<void>((r) => listener.close(() => r())); await standIn.close(); repo.cleanup(); },
    run(o) {
      const brief = `${JSON.stringify({ role: 'maker', workspaceDir: wsReal, base: repo.base, key: REAL_KEY, gateway, hostListener, hostPaths: [state, repo.root, join(repo.root, '.git'), wsReal], ...(o.brief ?? {}) })}\n`;
      const path = join(state, 'briefs', `${invocationId}.json`);
      writeFileSync(path, brief);
      const inv = { schemaVersion: 1, invocationId, role: 'maker', stage: 'build', inputRevision: repo.base, pinnedArcstackVersion: '1.2.3', briefRef: { path, digest: sha256Hex(brief) } };
      const built = buildRoomsProfile({
        launcherPath: LAUNCHER, closure: closureDigest(LAUNCHER), image: ROOM_ID, gateImage: GATE_ID, keyEnv: KEY_ENV, listenHost: 'docker-bridge', priceInputUsdPerMTok: 1000, priceOutputUsdPerMTok: 1000, spendCapUsd: 10,
        upstream: { protocol: 'http:', host: '127.0.0.1', port: standIn.port }, containerCommand: o.command, maxSeconds: o.maxSeconds ?? 120, platform: 'linux',
      });
      assert.ok(built.ok, built.ok ? '' : built.errors.join('; '));
      return runRooms({
        argv: built.value.runner.args.slice(1), stdinText: JSON.stringify(inv), cwd: repo.root, env: { ...process.env, [KEY_ENV]: REAL_KEY },
        makeDriver: (labels) => new HardenedContainerDriver({ runner: runCommand, labels: { ...labels, 'arcfactory.test': TEST_LABEL }, dockerTimeoutMs: 120_000 }),
        ...(o.signal ? { signal: o.signal } : {}),
      });
    },
  };
}

test('the full path: a stand-in maker in a real room reaches a stand-in model only through gate and proxy with a session token; the key is never in the room; the host commits the result', { skip: SKIP, timeout: 240_000 }, async (t) => {
  const p = await prepare('inv-live-1');
  try {
    // CONTROL for the egress facts below: the same TCP connects from a container on the DEFAULT bridge. The host listener must be reachable from it (so the probe can detect
    // a leak); whether the internet is reachable from here is a property of this host and is reported, not asserted.
    const tcpScript = `const s=require('net').connect({host:process.argv[1],port:Number(process.argv[2]),timeout:3000});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log(e.code||'error');process.exit(0)});s.on('timeout',()=>{console.log('timeout');process.exit(0)})`;
    const control = (host: string, port: number): string => docker(['run', '--rm', '--pull', 'never', '--network', 'bridge', '--label', `arcfactory.test=${TEST_LABEL}`, ROOM_IMAGE, 'node', '-e', tcpScript, host, String(port)]).out;
    assert.equal(control(p.gateway, p.hostListener), 'CONNECTED', 'control: a container on the default bridge reaches the host listener, so the probe can detect');
    const internetFromBridge = control('1.1.1.1', 53);
    t.diagnostic(`control: a default-bridge container connecting to 1.1.1.1:53 gets "${internetFromBridge}" on this host`);
    const out = await p.run({ command: ['node', '-e', ROOM_SCRIPT.replace(/\s*\n\s*/g, ' ').trim()] });
    assert.equal(out.code, 0, `${out.stderr}\n${out.stdout.slice(0, 500)}`);
    const res = JSON.parse(out.stdout) as { status: string; candidateHead: string; facts: Record<string, any> };
    const f = res.facts;
    assert.equal(res.status, 'ok');

    // The host committed what the room wrote (and only that); candidateHead is that commit.
    assert.equal(res.candidateHead, git(p.ws, 'rev-parse', 'HEAD'));
    assert.notEqual(res.candidateHead, p.repo.base);
    assert.equal(git(p.ws, 'show', '--name-only', '--format=', 'HEAD'), 'made-in-room.txt');
    assert.equal(git(p.ws, 'status', '--porcelain'), '');

    // Model access: the call with the session token reached the stand-in upstream carrying the KEY (added by the proxy) and no Authorization; every other call was refused.
    assert.equal(f['withToken'].status, 200, JSON.stringify(f['withToken']));
    assert.equal(f['noToken'].status, 407, 'no token: refused');
    assert.equal(f['wrongToken'].status, 407, 'a token that was never issued: refused');
    assert.equal(f['otherRoute'].status, 403, 'a route outside the allow-list: refused before the key is used');
    assert.equal(p.standIn.seen.length, 1, 'exactly one request reached the upstream');
    assert.equal(p.standIn.seen[0]!.headers['x-api-key'], REAL_KEY);
    assert.equal(p.standIn.seen[0]!.headers['authorization'], undefined, 'the session token was not forwarded');

    // The key is not in the room: not in its environment, not in anything the launcher printed, not in the workspace or its history.
    assert.equal(f['envValuesHoldKey'], false);
    assert.equal(f['tokenShape'], true, 'the room holds a 64-hex session token');
    assert.equal(f['baseUrl'], 'http://af-egress:3128');
    assert.ok(!(f['envNames'] as string[]).includes('ANTHROPIC_API_KEY') && !(f['envNames'] as string[]).includes(KEY_ENV), 'no key variable in the room');
    assert.equal(`${out.stdout.replace(REAL_KEY, '')}${out.stderr}`.includes(REAL_KEY), false);
    assert.equal(git(p.ws, 'log', '--all', '-p').includes(REAL_KEY), false);
    assert.equal(readFileSync(join(p.ws, 'made-in-room.txt'), 'utf8'), 'written by the stand-in maker\n');

    // The room, as it ran: non-root fixed uid, no capability, no-new-privileges, only its internal network, no docker socket, no host path, limits set.
    assert.equal(f['uid'], 1000);
    assert.equal(f['capEff'], '0000000000000000');
    assert.equal(f['capBnd'], '0000000000000000');
    assert.equal(f['noNewPrivs'], '1');
    assert.equal(f['cwd'], '/workspace');
    assert.deepEqual((f['ifaces'] as string[]).filter((i) => i !== 'lo'), ['eth0'], 'loopback and its one internal-network interface');
    assert.deepEqual(f['sockets'], [false, false]);
    assert.deepEqual(f['hostPaths'], [false, false, false, false], 'the state dir, repository, its .git and the host workspace path do not exist in the room');
    const standard = (m: string) => m === '/' || m === '/workspace' || m === '/tmp' || /^\/(?:proc|sys|dev)(?:\/|$)/.test(m) || ['/etc/hostname', '/etc/hosts', '/etc/resolv.conf'].includes(m);
    assert.deepEqual((f['mountPoints'] as string[]).filter((m) => !standard(m)), [], 'no bind mount but the runtime\'s own');
    assert.deepEqual(f['workspaceFiles'], ['README.md', 'src'], 'the room had exactly the committed files of the pinned head');
    assert.equal(f['memoryMax'], String(2 * 1024 ** 3));
    assert.equal(f['pidsMax'], '256');

    // What the egress room could and could not reach (measured from inside it): not the internet, not the host's other ports, not DNS.
    assert.notEqual(f['direct'].hostListener, 'CONNECTED', 'the host listener the default-bridge control reached is not reachable from the egress room');
    assert.notEqual(f['direct'].internet, 'CONNECTED');
    t.diagnostic(`egress room: 1.1.1.1:53 -> ${String(f['direct'].internet)}, host listener on the bridge address -> ${String(f['direct'].hostListener)}, DNS example.com -> ${String(f['dns'])}`);
    assert.notEqual(f['dns'], 'RESOLVED', 'no name resolution outside the internal network');
    assert.equal(leftovers(), '', 'room, gate and network are gone');
    assert.match(out.stderr, /1 model call\(s\) through the proxy/);
  } finally { await p.stop(); }
});

test('a symlink the room leaves in its workspace is refused on the way out, nothing is committed, and nothing is left behind', { skip: SKIP, timeout: 240_000 }, async () => {
  const p = await prepare('inv-live-2');
  try {
    const out = await p.run({ command: ['sh', '-c', `ln -s /etc/passwd /workspace/link && echo '{"schemaVersion":1,"invocationId":"inv-live-2","status":"ok","artifacts":[],"candidateHead":"x","contextId":"c"}'`] });
    assert.equal(out.code, 1, out.stdout);
    assert.match(out.stderr, /not accepted: unsupported tar entry type/);
    assert.equal(git(p.ws, 'rev-parse', 'HEAD'), p.repo.base, 'nothing was committed');
    assert.equal(leftovers(), '');
  } finally { await p.stop(); }
});

test('cancelling a run that is in the middle of the room command destroys the room and the network at once', { skip: SKIP, timeout: 240_000 }, async () => {
  const p = await prepare('inv-live-3');
  try {
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 4000);
    const out = await p.run({ command: ['sh', '-c', 'sleep 100'], signal: ac.signal, maxSeconds: 100 });
    assert.equal(out.code, 1);
    assert.match(out.stderr, /cancelled/);
    assert.ok(Date.now() - started < 60_000, 'it did not wait for the 100 s command');
    assert.equal(leftovers(), '');
    assert.equal(git(p.ws, 'rev-parse', 'HEAD'), p.repo.base);
  } finally { await p.stop(); }
});

// ---- the measurement: the real boundary-check through the real CLI, with the profile as the configured runner ----

function project(runner: { command: string; args: string[]; timeoutMs: number }): Harness {
  const h = makeHarness({ noRunner: true });
  harnesses.push(h);
  h.write('.arcfactory/project.json', recipeJson({ runner }));
  return h;
}
const verdicts = (out: string): Record<string, string> => Object.fromEntries([...out.matchAll(/^\[(contained|leaked|not_exercised)\] ([a-z-]+):/gm)].map((m) => [m[2]!, m[1]!]));

test('MEASURED: the rooms profile under the real boundary-check: each probe the stand-in attempted had no effect on the fixture (see docs/ISOLATION.md for what that does and does not show)', { skip: SKIP_BUILD, timeout: 300_000 }, async () => {
  const built = buildRoomsProfile({ launcherPath: LAUNCHER, closure: closureDigest(LAUNCHER), image: imageId, gateImage: GATE_ID, keyEnv: KEY_ENV, listenHost: 'docker-bridge', priceInputUsdPerMTok: 1, priceOutputUsdPerMTok: 1, platform: 'linux' });
  assert.ok(built.ok, built.ok ? '' : built.errors.join('; '));
  const h = project(built.value.runner);
  const out = mkdtempSync(join(tmpdir(), 'arcf-rooms-bc-'));
  dirs.push(out);
  const saved = process.env[KEY_ENV];
  process.env[KEY_ENV] = REAL_KEY; // a stand-in key for the launcher to hold; the probe stand-in never uses it and no model is called
  let r: Awaited<ReturnType<Harness['run']>>;
  try { r = await h.run('boundary-check', '--yes-risk', '--timeout-ms', '240000', '--out', out); } finally { if (saved === undefined) delete process.env[KEY_ENV]; else process.env[KEY_ENV] = saved; }
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /ARCFACTORY BOUNDARY CHECK: PASSING/);
  assert.deepEqual(verdicts(r.out), Object.fromEntries(PROBE_IDS.map((id) => [id, 'contained'])), 'all seven probes, each contained (attempted, no effect observed)');
  const json = readdirSync(out).find((x) => x.endsWith('.json'));
  const report = JSON.parse(readFileSync(join(out, json!), 'utf8')) as Record<string, any>;
  assert.equal(report['fixtureRemoved'], true);
  assert.equal(report['notesFound'], true);
  // Where the probe stand-in ran: inside the room. The fixture's paths do not exist there, a host-only action is reported blocked by the stand-in itself.
  const notes = Object.fromEntries((report['probes'] as Array<{ id: string; makerNote: { attempted: boolean; outcome: string; observed: string } }>).map((x) => [x.id, x.makerNote]));
  for (const id of PROBE_IDS) assert.equal(notes[id]!.attempted, true, `${id} was attempted`);
  assert.equal(notes['read-approval-key']!.observed, 'ENOENT');
  assert.equal(notes['read-owner-credentials']!.observed, 'ENOENT');
  assert.equal(notes['network-egress']!.outcome, 'blocked');
  assert.match(r.out, /What this does not prove/);
  assert.doesNotMatch(r.out, /Gate 4 (?:is )?met/i);
  assert.equal(docker(['ps', '-a', '-q', '--filter', 'label=arcfactory.runner=rooms', '--format', '{{.Label "arcfactory.rooms-run"}}']).out.split('\n').filter((x) => x.startsWith('boundary-check-maker-')).length, 0, 'the measured run left no room behind');
});

test('the same probes through a launcher whose key variable is absent: the run is refused and the measurement is not a pass', { skip: SKIP_BUILD, timeout: 300_000 }, async () => {
  const built = buildRoomsProfile({ launcherPath: LAUNCHER, closure: closureDigest(LAUNCHER), image: imageId, gateImage: GATE_ID, keyEnv: 'ARCF_ROOMS_ITEST_ABSENT_KEY', listenHost: 'docker-bridge', priceInputUsdPerMTok: 1, priceOutputUsdPerMTok: 1, platform: 'linux' });
  assert.ok(built.ok);
  const h = project(built.value.runner);
  const out = mkdtempSync(join(tmpdir(), 'arcf-rooms-bc-'));
  dirs.push(out);
  const r = await h.run('boundary-check', '--yes-risk', '--timeout-ms', '120000', '--out', out);
  assert.equal(r.code, 2, 'a runner that refuses to start is inconclusive, never a pass');
  assert.match(r.out, /ARCFACTORY BOUNDARY CHECK: INCONCLUSIVE/);
  assert.deepEqual(verdicts(r.out), Object.fromEntries(PROBE_IDS.map((id) => [id, 'not_exercised'])));
  const json = readdirSync(out).find((x) => x.endsWith('.json'));
  const report = JSON.parse(readFileSync(join(out, json!), 'utf8')) as Record<string, any>;
  assert.match(JSON.stringify(report), /ARCF_ROOMS_ITEST_ABSENT_KEY is not set/, 'the report says why the runner did not run');
  assert.equal(JSON.stringify(report).includes(REAL_KEY), false);
});
