import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCredentialProxy } from '../../src/credproxy/proxy.ts';
import type { CredentialProxy } from '../../src/credproxy/types.ts';
import { sha256Hex } from '../../src/domain/digest.ts';
import { applyRoomFiles, gitNameProblem, runRooms } from '../../src/runner-profile/rooms-runner.ts';
import type { RoomsRunInput } from '../../src/runner-profile/rooms-runner.ts';
import { buildRoomsProfile } from '../../src/runner-profile/rooms.ts';
import { closureDigest, renderRoomsArgs, parseRoomsArgs } from '../../src/runner-profile/rooms-config.ts';
import { HardenedContainerDriver } from '../../src/rooms/container-driver.ts';
import { createWorkspace } from '../../src/workspace/index.ts';
import { startStandIn, REAL_KEY } from '../credproxy/helpers.ts';
import type { StandIn } from '../credproxy/helpers.ts';
import { git, makeRepo } from '../workspace/helpers.ts';
import type { TestRepo } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { fakeDocker, GATE_IMAGE_ID, ROOM_IMAGE_ID } from './rooms-fake.ts';
import type { ExecCall, ExecHandler, FakeDocker } from './rooms-fake.ts';

// The rooms launcher with a FAKE docker (in memory) and the REAL credential proxy in front of a local stand-in for the model API. No Docker is needed: these
// tests prove what the launcher refuses, what it sends to docker, what the room is given, what is copied in and out, what is committed on the host, and what
// is torn down. That a real daemon enforces the room is rooms.integration.test.ts.

const LAUNCHER = new URL('../../src/runner-profile/rooms-runner.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const CLOSURE = closureDigest(LAUNCHER);
const KEY_ENV = 'ARCF_TEST_MODEL_KEY';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

interface World {
  repo: TestRepo; root: string; state: string; ws: string; fake: FakeDocker; standIn: StandIn;
  proxies: CredentialProxy[]; revoked: string[]; issued: string[];
  argv(over?: Partial<Parameters<typeof buildRoomsProfile>[0]>): string[];
  run(over?: Partial<RoomsRunInput>, o?: { role?: string; inv?: Record<string, unknown>; brief?: Record<string, unknown> | null }): ReturnType<typeof runRooms>;
}

const gatePort = (f: FakeDocker): number => {
  for (const c of f.containers.values()) {
    const script = c.args.find((a) => a.startsWith('const n=require'));
    const m = script && /n\.connect\((\d+),/.exec(script);
    if (m) return Number(m[1]);
  }
  throw new Error('no gate in the fake docker');
};

/** What a maker in the room does to call the model: a POST to the proxy through the gate's port with the session token it was given (the fake stands in for the gate relay). */
function callModel(port: number, token: string | undefined, path = '/v1/messages'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d)).on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end('{"model":"x","messages":[]}');
  });
}

async function world(opts: { files?: Record<string, string>; onExec?: ExecHandler } = {}): Promise<World> {
  const repo = makeRepo(opts.files);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-rooms-')));
  const state = join(root, 'state');
  mkdirSync(join(state, 'briefs'), { recursive: true });
  const ws = join(root, 'state-workspaces', 'run-1');
  const standIn = await startStandIn();
  const fake = fakeDocker(opts.onExec ? { onExec: opts.onExec } : {});
  const w: World = {
    repo, root, state, ws, fake, standIn, proxies: [], revoked: [], issued: [],
    argv: (over = {}) => {
      const b = buildRoomsProfile({
        launcherPath: LAUNCHER, closure: CLOSURE, keyEnv: KEY_ENV, image: ROOM_IMAGE_ID, gateImage: GATE_IMAGE_ID, priceInputUsdPerMTok: 1, priceOutputUsdPerMTok: 1, listenHost: '127.0.0.1', platform: 'linux',
        upstream: { protocol: 'http:', host: '127.0.0.1', port: standIn.port }, containerCommand: ['node', '/opt/arcfactory/probe-maker.ts'], ...over,
      });
      assert.ok(b.ok, b.ok ? '' : b.errors.join('; '));
      return b.value.runner.args.slice(1);
    },
    async run(over = {}, o = {}) {
      const role = o.role ?? 'maker';
      const brief = o.brief === null ? '{}\n' : `${JSON.stringify({ role, workspaceDir: ws, base: repo.base, ...(o.brief ?? {}) }, null, 2)}\n`;
      const path = join(state, 'briefs', 'run-1-brief.json');
      writeFileSync(path, brief);
      const inv = { schemaVersion: 1, invocationId: 'inv-1', role, stage: 'build', inputRevision: repo.base, pinnedArcstackVersion: '1.2.3', briefRef: { path, digest: sha256Hex(brief) }, ...(o.inv ?? {}) };
      return runRooms({
        argv: w.argv(), stdinText: JSON.stringify(inv), cwd: repo.root, env: { PATH: process.env['PATH'], [KEY_ENV]: REAL_KEY }, runner: fake.runner,
        makeDriver: (labels) => new HardenedContainerDriver({ runner: fake.runner, labels, dockerTimeoutMs: 5000 }),
        startProxy: async (po) => {
          const p = await startCredentialProxy(po);
          const issue = p.issueToken.bind(p);
          const revoke = p.revokeToken.bind(p);
          p.issueToken = (role, opts) => { const t = issue(role, opts); w.issued.push(t); return t; };
          p.revokeToken = (t) => { w.revoked.push(t); revoke(t); };
          w.proxies.push(p);
          return p;
        },
        ...over,
      });
    },
  };
  cleanups.push(async () => { for (const p of w.proxies) await p.close().catch(() => undefined); await standIn.close(); repo.cleanup(); rmRetry(root); });
  return w;
}

async function makeWorktree(w: World): Promise<void> {
  const made = await createWorkspace({ repoRoot: w.repo.root, base: w.repo.base, dir: w.ws, stateDir: w.state });
  assert.ok(made.ok, made.ok ? '' : made.errors.join('; '));
}

const OK = (inv = 'inv-1'): string => `${JSON.stringify({ schemaVersion: 1, invocationId: inv, status: 'ok', artifacts: [], candidateHead: 'a'.repeat(40), contextId: 'room-test' })}\n`;
const leftovers = (f: FakeDocker): string => `${f.containers.size} container(s), ${f.networks.size} network(s)`;

test('a maker through a room: the key never reaches docker, the room, the output or the workspace; the room holds only a session token; the host commits the result and the token is revoked', async () => {
  let modelReply: { status: number; body: string } | undefined;
  let unauth: { status: number; body: string } | undefined;
  let wrongRoute: { status: number; body: string } | undefined;
  const w = await world({
    onExec: async (call: ExecCall) => {
      const port = gatePort(w.fake);
      modelReply = await callModel(port, call.env['ANTHROPIC_AUTH_TOKEN']);
      unauth = await callModel(port, undefined);
      wrongRoute = await callModel(port, call.env['ANTHROPIC_AUTH_TOKEN'], '/v1/models');
      call.container.fs.set('made-in-room.txt', { data: Buffer.from('a brand new file made in the room\n'), mode: 0o644 });
      call.container.fs.set('src/a.ts', { data: Buffer.from('export const a = 2;\n'), mode: 0o644 });
      call.container.fs.delete('README.md');
      return { code: 0, stdout: OK() };
    },
  });
  await makeWorktree(w);
  const out = await w.run();
  assert.equal(out.code, 0, out.stderr);
  const result = JSON.parse(out.stdout) as { status: string; candidateHead: string; usage: { source: string; requests: number } };
  assert.equal(result.status, 'ok');
  assert.equal(result.usage.source, 'proxy', 'the launcher writes the proxy meter into the result');
  assert.ok(result.usage.requests >= 1);

  // The host committed the room's files: a new file, a changed file, a deleted file; candidateHead is that commit, not the stand-in's value.
  assert.equal(result.candidateHead, git(w.ws, 'rev-parse', 'HEAD'));
  assert.notEqual(result.candidateHead, w.repo.base);
  assert.equal(git(w.ws, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort().join('|'), ['A\tmade-in-room.txt', 'D\tREADME.md', 'M\tsrc/a.ts'].sort().join('|'));
  assert.equal(git(w.ws, 'status', '--porcelain'), '');

  // The room: one room and one gate, created with the hardening, no mount, and a session token (never the key) in its environment.
  const rooms = w.fake.calls.filter((c) => c.args[0] === 'create');
  assert.equal(rooms.length, 2, 'one gate and one room');
  const room = rooms.map((c) => c.args).find((a) => a.includes('--entrypoint') && a[a.indexOf('--entrypoint') + 1] === 'sleep')!;
  for (const flag of ['--cap-drop=ALL', '--security-opt=no-new-privileges']) assert.ok(room.includes(flag), flag);
  assert.ok(room.some((a) => a.startsWith('--network=af-builder-') && a.endsWith('-net')), 'its own internal network, never host or bridge');
  for (const forbidden of ['-v', '--volume', '--mount', '--privileged', '--env-file', '-p']) assert.equal(room.includes(forbidden), false, forbidden);
  assert.ok(room.includes('--label') && room.includes('arcfactory.runner=rooms'), 'labelled for the sweep');
  assert.equal(w.issued.length, 1, 'exactly one session token was issued');
  const token = w.issued[0]!;
  const createArgs = room.join('\n');
  assert.ok(createArgs.includes(`ANTHROPIC_AUTH_TOKEN=${token}`), 'the room has the session token');
  assert.ok(createArgs.includes('ANTHROPIC_BASE_URL=http://af-egress:3128'));
  assert.equal(createArgs.includes(REAL_KEY), false, 'the key is not in the room\'s create options');

  // The model call through the proxy: the stand-in upstream received the KEY (added by the proxy), and the room's own Authorization header was dropped.
  assert.equal(modelReply?.status, 200, JSON.stringify(modelReply));
  assert.equal(w.standIn.seen.length, 1);
  assert.equal(w.standIn.seen[0]!.headers['x-api-key'], REAL_KEY);
  assert.equal(w.standIn.seen[0]!.headers['authorization'], undefined, 'the session token never went upstream');
  assert.equal(unauth?.status, 407, 'no token, no access');
  assert.equal(wrongRoute?.status, 403, 'a route that is not allowed never carries the key');
  assert.equal(w.standIn.seen.length, 1, 'only the allowed call reached the upstream');

  // The key appears nowhere: not in any docker argument or stdin or answer, not in what the launcher printed, not in the workspace files or history.
  assert.equal(w.fake.text().includes(REAL_KEY), false, 'docker never saw the key');
  assert.equal(`${out.stdout}${out.stderr}`.includes(REAL_KEY), false, 'the launcher printed no key');
  assert.equal(`${out.stdout}${out.stderr}`.includes(token), false, 'nor the token');
  assert.equal(git(w.ws, 'log', '--all', '-p').includes(REAL_KEY), false);
  // The envelope sent to the room carries the brief text and not the host path of the brief file (the private state dir).
  const execCall = w.fake.calls.find((c) => c.args[0] === 'exec' && !/^sh$/.test(c.args[c.args.length - 3] ?? '') && typeof c.input === 'string' && c.input.includes('arcfactory.container-invocation'))!;
  const envelope = JSON.parse(execCall.input as string) as { kind: string; invocation: { briefRef: { path: string } }; brief: string; workspace: string };
  assert.equal(envelope.workspace, '/workspace');
  assert.equal(envelope.invocation.briefRef.path, 'envelope:brief');
  assert.equal((execCall.input as string).includes(join(w.state, 'briefs')), false);

  // Torn down: nothing left, token revoked (the same token), proxy closed.
  assert.equal(leftovers(w.fake), '0 container(s), 0 network(s)');
  assert.deepEqual(w.revoked, [token]);
  await assert.rejects(callModel(w.proxies[0]!.port, token), 'the proxy is closed');
  assert.match(out.stderr, /1 model call\(s\) through the proxy, an estimated \$0\.0010 metered against the advisory \$5 cap; 2 request\(s\) refused/);
});

test('the output scrub: a key or session token that a room (or an upstream error it relays) prints is replaced before it leaves the launcher', async () => {
  let token = '';
  const w = await world({
    onExec: (call: ExecCall) => {
      token = call.env['ANTHROPIC_AUTH_TOKEN'] ?? '';
      const leak = `upstream said: bad key ${REAL_KEY} and token ${token}`;
      return { code: 0, stdout: `${JSON.stringify({ schemaVersion: 1, invocationId: 'inv-1', status: 'failed', artifacts: [], message: leak })}\n`, stderr: leak };
    },
  });
  await makeWorktree(w);
  const out = await w.run();
  assert.notEqual(token, '');
  const all = `${out.stdout}${out.stderr}`;
  assert.equal(all.includes(REAL_KEY), false, 'the key was scrubbed');
  assert.equal(all.includes(token), false, 'the token was scrubbed');
  assert.match(all, /\[redacted\]/, 'the leak was present before the scrub, so this is not vacuous');
});

test('the process environment is cleaned: when the key is read from process.env it is removed from it, so a child process never inherits it', async () => {
  const w = await world({ onExec: () => ({ code: 0, stdout: OK() }) });
  await makeWorktree(w);
  process.env[KEY_ENV] = REAL_KEY;
  try {
    const out = await w.run({ env: process.env });
    assert.equal(out.code, 0, out.stderr);
    assert.equal(process.env[KEY_ENV], undefined, 'the launcher removed the key variable from its own environment once it had it');
  } finally { delete process.env[KEY_ENV]; }
});

test('the room is destroyed and the token revoked when the command fails, times out or the run is cancelled; nothing is left behind', async () => {
  for (const mode of ['exit', 'timeout', 'abort'] as const) {
    const ac = new AbortController();
    const w = await world({
      onExec: async (call) => {
        if (mode === 'exit') return { code: 3, stderr: 'boom\n' };
        if (mode === 'timeout') return { code: null, timedOut: true };
        ac.abort();
        // The room "runs" until it is removed, as a real exec dies with its container.
        for (let i = 0; i < 400 && w.fake.containers.has(call.container.name); i++) await new Promise((r) => setTimeout(r, 5));
        return { code: 137 };
      },
    });
    await makeWorktree(w);
    const out = await w.run(mode === 'abort' ? { signal: ac.signal } : {});
    assert.notEqual(out.code, 0, mode);
    assert.equal(out.stdout, '', mode);
    if (mode === 'exit') { assert.equal(out.code, 3); assert.match(out.stderr, /exited with code 3[\s\S]*boom/); }
    if (mode === 'timeout') assert.match(out.stderr, /did not finish within 1800 seconds; the room was destroyed/);
    if (mode === 'abort') assert.match(out.stderr, /cancelled/);
    assert.equal(leftovers(w.fake), '0 container(s), 0 network(s)', mode);
    assert.equal(w.issued.length, 1, mode);
    assert.deepEqual(w.revoked, w.issued, `${mode}: the token was revoked`);
    await assert.rejects(callModel(w.proxies[0]!.port, w.issued[0]), `${mode}: the proxy is closed`);
    assert.equal(git(w.ws, 'rev-parse', 'HEAD'), w.repo.base, `${mode}: nothing was committed`);
    assert.equal(w.fake.text().includes(REAL_KEY), false, mode);
  }
});

test('a failure while the room is being made tears down what exists, revokes the token and reports the failure', async () => {
  const w = await world();
  await makeWorktree(w);
  w.fake.failOn.add('start');
  const out = await w.run();
  assert.equal(out.code, 1);
  assert.match(out.stderr, /docker start failed/);
  assert.equal(leftovers(w.fake), '0 container(s), 0 network(s)');
  assert.deepEqual(w.revoked, w.issued);
});

test('a teardown that fails is said loudly with the sweep command, and the sweep is tried by label', async () => {
  const w = await world({ onExec: () => ({ code: 0, stdout: OK() }) });
  await makeWorktree(w);
  w.fake.failOn.add('rm');
  const out = await w.run();
  assert.equal(out.code, 0, 'the maker result itself is kept');
  assert.match(out.stderr, /warning: room cleanup did not finish/);
  assert.match(out.stderr, /--sweep/);
  assert.ok(w.fake.calls.some((c) => c.args[0] === 'ps' && c.args.includes('label=arcfactory.rooms-run=' + (/arcfactory\.rooms-run=([A-Za-z0-9._-]+)/.exec(w.fake.text())?.[1] ?? 'x'))), 'the run label was swept');
  assert.deepEqual(w.revoked, w.issued, 'the token was revoked even though the room could not be removed');
});

test('the pre-copy secret scan blocks before any docker call, proxy or token, and names the file and rule but never the secret', async () => {
  const secret = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123456789';
  const w = await world({ files: { 'README.md': 'hi\n', 'config/settings.txt': `anthropic = ${secret}\n` } });
  await makeWorktree(w);
  const out = await w.run();
  assert.equal(out.code, 1);
  assert.match(out.stderr, /pre-copy secret scan blocked the run; nothing was copied and no room, proxy or token was created/);
  assert.match(out.stderr, /config\/settings\.txt:1 \(anthropic-api-key\)/);
  assert.equal(`${out.stderr}${out.stdout}`.includes(secret), false);
  assert.equal(w.fake.calls.length, 0, 'docker was not called at all');
  assert.equal(w.proxies.length, 0, 'no proxy was started');
  assert.equal(w.issued.length, 0, 'no token was issued');
});

test('a secret in a role\'s plain workspace directory (a checker\'s view) is blocked the same way', async () => {
  const w = await world();
  const view = join(w.root, 'view');
  mkdirSync(view);
  writeFileSync(join(view, 'note.txt'), 'token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"\n');
  const out = await w.run({}, { role: 'checker', brief: { workspaceDir: view, readOnly: true } });
  assert.equal(out.code, 1);
  assert.match(out.stderr, /secret scan blocked the run/);
  assert.equal(w.fake.calls.length, 0);
});

test('the run is refused, before any docker call, when the key variable is absent, empty or not a usable key; the value is never shown', async () => {
  const w = await world();
  await makeWorktree(w);
  for (const [env, expect] of [
    [{ PATH: process.env['PATH'] }, new RegExp(`the environment variable ${KEY_ENV} is not set`)],
    [{ PATH: process.env['PATH'], [KEY_ENV]: '' }, new RegExp(`the environment variable ${KEY_ENV} is not set`)],
    [{ PATH: process.env['PATH'], [KEY_ENV]: 'short key' }, /not a usable key/],
    [{ PATH: process.env['PATH'], [KEY_ENV]: `${REAL_KEY}\nsecond-line` }, /not a usable key/],
  ] as const) {
    const out = await w.run({ env: env as NodeJS.ProcessEnv });
    assert.equal(out.code, 1);
    assert.match(out.stderr, expect);
    assert.equal(out.stderr.includes(REAL_KEY), false);
    assert.equal(out.stderr.includes('short key'), false, 'a bad value is not echoed either');
  }
  assert.equal(w.fake.calls.length, 0, 'docker was never called');
  assert.equal(w.proxies.length, 0);
  assert.equal(git(w.ws, 'rev-parse', 'HEAD'), w.repo.base);
});

test('unsafe or unknown options are refused with a reason, before any docker call', async () => {
  const w = await world();
  await makeWorktree(w);
  const base = w.argv();
  const at = (flag: string): number => base.indexOf(flag);
  const set = (flag: string, value: string): string[] => base.map((a, i) => (i === at(flag) + 1 ? value : a));
  const mutants: Array<[string, string[], RegExp]> = [
    ['privileged', ['--privileged', ...base], /--privileged is not part of the rooms profile/],
    ['host mount', ['-v', '/:/host', ...base], /-v is not part of the rooms profile/],
    ['--mount', ['--mount', 'type=bind,src=/,dst=/h', ...base], /--mount is not part of the rooms profile/],
    ['host network', ['--network', 'host', ...base], /--network is not part of the rooms profile/],
    ['env passthrough', ['--env', 'GH_TOKEN', ...base], /--env is not part of the rooms profile/],
    ['an env file', ['--env-file', '.env', ...base], /--env-file is not part of the rooms profile/],
    ['proxy on every interface', set('--proxy-listen-host', '0.0.0.0'), /expose the credential proxy on every interface/],
    ['proxy on a public address', set('--proxy-listen-host', '8.8.8.8'), /is not allowed/],
    ['a key-env that is a value', set('--key-env', 'sk-ant=abc'), /NAME of an environment variable/],
    ['an image with a space', set('--image', 'a b'), /image: must be/],
    ['a spend cap of zero', set('--spend-cap-usd', '0'), /spend-cap-usd: must be a positive number/],
    ['a negative price', set('--price-input-usd-per-mtok', '-1'), /not a valid number/],
    ['a route with a query', [...base.slice(0, at('--closure')), '--route', 'POST:/v1/messages?x=1', ...base.slice(at('--closure'))], /--route .* must look like/],
    ['a route that climbs', [...base.slice(0, at('--closure')), '--route', 'POST:/v1/../admin', ...base.slice(at('--closure'))], /route \/v1\/\.\.\/admin/],
    ['a plain-http public upstream', [...base.filter((a, i, all) => a !== '--upstream-url' && all[i - 1] !== '--upstream-url').slice(0, base.indexOf('--closure') - 2), '--upstream-url', 'http://example.com:80', ...base.filter((a, i, all) => a !== '--upstream-url' && all[i - 1] !== '--upstream-url').slice(base.indexOf('--closure') - 2)], /http: only for a loopback host/],
    ['too short a deadline', set('--max-seconds', '5'), /max-seconds/],
    ['the closure pin removed', base.slice(0, at('--closure')).concat(base.slice(at('--closure') + 2)), /--closure is required/],
    ['no command', base.slice(0, base.indexOf('--')), /the container command must follow "--"/],
    ['an empty command', base.slice(0, base.indexOf('--') + 1), /container command: must be a non-empty list/],
    ['a flag twice', [...base.slice(0, at('--closure')), '--cpus', '8', ...base.slice(at('--closure'))], /--cpus must be given once/],
  ];
  for (const [name, argv, expect] of mutants) {
    const out = await w.run({ argv });
    assert.equal(out.code, 1, name);
    assert.match(out.stderr, expect, name);
    assert.equal(out.stdout, '', name);
  }
  assert.equal(w.fake.calls.length, 0, 'not one docker call for any of them');
  assert.equal(w.proxies.length, 0);
});

test('the launcher refuses to run code that is not the code the profile was generated for (the closure pin)', async () => {
  const w = await world();
  await makeWorktree(w);
  const out = await w.run({ closureOf: () => 'f'.repeat(64) });
  assert.equal(out.code, 1);
  assert.match(out.stderr, /not the code this profile was generated for \(pinned [0-9a-f]{12}, found ffffffffffff\)/);
  assert.match(out.stderr, /Regenerate the profile/);
  assert.equal(w.fake.calls.length, 0);
  const moved = await w.run({ closureOf: () => { throw new Error('the launcher imports /x/y.ts, which does not exist'); } });
  assert.equal(moved.code, 1);
  assert.match(moved.stderr, /source could not be pinned/);
});

test('missing images are refused before the proxy starts, and the room is never pulled for', async () => {
  const w = await world();
  await makeWorktree(w);
  w.fake.images.delete(ROOM_IMAGE_ID);
  const out = await w.run();
  assert.equal(out.code, 1);
  assert.match(out.stderr, /the image sha256:a{64} is not present locally \(the rooms profile never pulls\)/);
  assert.equal(w.fake.verbs().includes('create'), false);
  assert.equal(w.fake.verbs().includes('pull'), false);
  assert.equal(w.proxies.length, 0);
});

test('docker-bridge resolves to the bridge gateway at each start, and anything else the daemon answers is refused', async () => {
  const w = await world({ onExec: () => ({ code: 0, stdout: OK() }) });
  await makeWorktree(w);
  const argv = w.argv({ listenHost: 'docker-bridge' });
  const ok = await w.run({ argv });
  assert.equal(ok.code, 0, ok.stderr);
  assert.ok(w.fake.calls.some((c) => c.args[0] === 'network' && c.args[1] === 'inspect' && c.args[2] === 'bridge'));
  assert.equal(w.proxies[0]!.host, '127.0.0.1', 'the proxy listens on the address docker reported');
  w.fake.gateway = 'not an address';
  const bad = await w.run({ argv });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /could not read the gateway address of the default docker bridge/);
});

test('refuses a workspace that is not clean, not at the pinned head, or not a linked worktree', async () => {
  const w = await world();
  await makeWorktree(w);
  writeFileSync(join(w.ws, 'untracked.txt'), 'x');
  const dirty = await w.run();
  assert.equal(dirty.code, 1);
  assert.match(dirty.stderr, /uncommitted or untracked files/);
  rmRetry(join(w.ws, 'untracked.txt'));
  const moved = await w.run({}, { inv: { inputRevision: 'b'.repeat(w.repo.base.length) } });
  assert.equal(moved.code, 1);
  assert.match(moved.stderr, /is not the invocation's inputRevision/);
  const plain = join(w.root, 'plain');
  mkdirSync(plain);
  writeFileSync(join(plain, 'f.txt'), 'x');
  const notWorktree = await w.run({}, { brief: { workspaceDir: plain } });
  assert.equal(notWorktree.code, 1);
  assert.match(notWorktree.stderr, /no \.git pointer file/);
  const repoItself = await w.run({}, { brief: { workspaceDir: w.repo.root } });
  assert.equal(repoItself.code, 1);
  assert.match(repoItself.stderr, /holds the brief or the repository|is the repository/);
  assert.equal(w.fake.calls.length, 0);
});

test('what goes in is the committed head only, as one tar owned by the room user; nothing else is copied', async () => {
  const w = await world({ files: { 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'bin/run.sh': '#!/bin/sh\n' }, onExec: () => ({ code: 0, stdout: OK() }) });
  await makeWorktree(w);
  const out = await w.run();
  assert.equal(out.code, 0, out.stderr);
  const cps = w.fake.calls.filter((c) => c.args[0] === 'cp');
  assert.equal(cps.filter((c) => c.args.includes('-')).length >= 1, true);
  assert.equal(cps.some((c) => c.args.some((a) => a.includes(w.ws) || a.includes(w.repo.root))), false, 'no host path is ever an argument of docker cp: the tar comes on stdin');
  assert.equal(w.fake.calls.some((c) => c.args.some((a) => a.includes(w.ws) || a.includes(w.state) || a.includes(w.repo.root))), false, 'no host path reaches docker at all');
});

test('the room\'s output is applied exactly: a ".git" path anywhere, a path that climbs is refused and nothing is committed', async () => {
  const cases: Array<[string, (c: ExecCall) => void, RegExp]> = [
    ['a .git directory', (c) => c.container.fs.set('.git/config', { data: Buffer.from('[core]\n'), mode: 0o644 }), /".git" component/],
    ['a nested .GIT directory', (c) => c.container.fs.set('sub/.GIT/hooks/post-commit', { data: Buffer.from('#!/bin/sh\n'), mode: 0o755 }), /".git" component/],
    ['an 8.3 git name', (c) => c.container.fs.set('GIT~1/x', { data: Buffer.from('x'), mode: 0o644 }), /".git" component/],
    ['a path that climbs', (c) => c.container.fs.set('a/../../escape.txt', { data: Buffer.from('x'), mode: 0o644 }), /was not accepted: unsafe tar path/],
    ['a Windows-reserved name', (c) => c.container.fs.set('aux.txt', { data: Buffer.from('x'), mode: 0o644 }), /was not accepted: unsafe tar path/],
    ['two paths that differ only in case', (c) => { c.container.fs.set('Case.txt', { data: Buffer.from('x'), mode: 0o644 }); c.container.fs.set('case.txt', { data: Buffer.from('y'), mode: 0o644 }); }, /collide/],
  ];
  for (const [name, mutate, expect] of cases) {
    const w = await world({ onExec: (c) => { mutate(c); return { code: 0, stdout: OK() }; } });
    await makeWorktree(w);
    const out = await w.run();
    assert.equal(out.code, 1, name);
    assert.match(out.stderr, expect, name);
    assert.equal(out.stdout, '', name);
    assert.equal(git(w.ws, 'rev-parse', 'HEAD'), w.repo.base, `${name}: nothing was committed`);
    assert.equal(existsSync(join(w.ws, '..', 'escape.txt')), false, name);
    assert.equal(leftovers(w.fake), '0 container(s), 0 network(s)', name);
  }
});

test('a maker result that is not ok is passed through and nothing is copied out or committed; a result that is not JSON is passed through for the controller to reject', async () => {
  const blocked = await world({ onExec: (c) => { c.container.fs.set('x.txt', { data: Buffer.from('x'), mode: 0o644 }); return { code: 0, stdout: `${JSON.stringify({ schemaVersion: 1, invocationId: 'inv-1', status: 'blocked', blockedReason: 'nope' })}\n` }; } });
  await makeWorktree(blocked);
  const a = await blocked.run();
  assert.equal(a.code, 0);
  assert.equal(JSON.parse(a.stdout).status, 'blocked');
  assert.equal(git(blocked.ws, 'rev-parse', 'HEAD'), blocked.repo.base);
  assert.equal(blocked.fake.calls.some((c) => c.args[0] === 'cp' && c.args.includes('-') && c.args.some((x) => /^af-.*:\/workspace$/.test(x))), false, 'no copy-out for a result that is not ok');
  const garbage = await world({ onExec: () => ({ code: 0, stdout: 'not json' }) });
  await makeWorktree(garbage);
  const b = await garbage.run();
  assert.equal(b.code, 0);
  assert.equal(b.stdout, 'not json');
});

test('a checker gets the same room with a read-only workspace: files copied in, nothing copied out or changed on the host', async () => {
  const w = await world({ onExec: (c) => { c.container.fs.set('scribble.txt', { data: Buffer.from('x'), mode: 0o644 }); return { code: 0, stdout: OK() }; } });
  const view = join(w.root, 'view');
  mkdirSync(join(view, 'src'), { recursive: true });
  writeFileSync(join(view, 'src', 'a.ts'), 'export const a = 1;\n');
  mkdirSync(join(view, '.git'));
  writeFileSync(join(view, '.git', 'HEAD'), 'ref: refs/heads/x\n');
  const out = await w.run({}, { role: 'checker', brief: { workspaceDir: view, readOnly: true } });
  assert.equal(out.code, 0, out.stderr);
  const room = [...w.fake.calls].find((c) => c.args[0] === 'cp' && c.args.includes('-'));
  assert.ok(room);
  assert.deepEqual(readdirSync(view).sort(), ['.git', 'src'], 'the host view is unchanged');
  assert.equal(JSON.parse(out.stdout).status, 'ok');
  assert.equal(w.fake.calls.some((c) => c.args[0] === 'cp' && c.args.some((x) => /:\/workspace$/.test(x)) && c.args.includes('-') && c.args[1] !== '-a'), false);
  assert.equal(leftovers(w.fake), '0 container(s), 0 network(s)');
});

test('a role with no workspace (a planner) gets an empty one; a symlink in a plain workspace is refused', async () => {
  const w = await world({ onExec: () => ({ code: 0, stdout: OK() }) });
  const out = await w.run({}, { role: 'planner', brief: null });
  assert.equal(out.code, 0, out.stderr);
  const created = [...w.fake.containers.values()];
  assert.equal(created.length, 0);
  const view = join(w.root, 'view2');
  mkdirSync(view);
  writeFileSync(join(w.root, 'outside.txt'), 'x');
  try { symlinkSync(join(w.root, 'outside.txt'), join(view, 'link')); } catch { return; /* no symlink right on this host */ }
  const refused = await w.run({}, { role: 'checker', brief: { workspaceDir: view, readOnly: true } });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /holds a symlink or junction/);
});

test('applyRoomFiles (review #3, D3): nothing is written or deleted through a symlinked directory in the worktree', async () => {
  const w = await world({ files: { 'src/keep.txt': 'k\n' } });
  await makeWorktree(w);
  const outside = join(w.root, 'outside-dir');
  mkdirSync(outside);
  writeFileSync(join(outside, 'victim.txt'), 'precious');
  try { symlinkSync(outside, join(w.ws, 'node_modules')); } catch { return; /* no symlink right on this host */ }
  assert.throws(() => applyRoomFiles(w.ws, [], [{ path: 'node_modules/evil.txt', mode: 0o644, data: Buffer.from('e') }]), /link or not a directory/);
  assert.equal(existsSync(join(outside, 'evil.txt')), false, 'nothing landed outside the worktree');
  // A committed directory swapped for a link: removing the snapshot's paths must not follow it either.
  rmSync(join(w.ws, 'src'), { recursive: true, force: true });
  symlinkSync(outside, join(w.ws, 'src'));
  writeFileSync(join(outside, 'keep.txt'), 'precious too');
  assert.throws(() => applyRoomFiles(w.ws, ['src/keep.txt'], []), /link or not a directory/);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'precious too', 'nothing was deleted outside the worktree');
});

test('applyRoomFiles: a directory and a file may swap places, deletions are exact, an ignored file in the way is an error, and .git names are refused', async () => {
  const w = await world({ files: { 'a/x.txt': 'x\n', 'keep.txt': 'k\n', 'dir-to-file/inner.txt': 'i\n' } });
  await makeWorktree(w);
  const snapshot = ['a/x.txt', 'keep.txt', 'dir-to-file/inner.txt'];
  applyRoomFiles(w.ws, snapshot, [
    { path: 'keep.txt', mode: 0o644, data: Buffer.from('k2\n') }, { path: 'dir-to-file', mode: 0o644, data: Buffer.from('now a file\n') }, { path: 'new/deep/er.txt', mode: 0o755, data: Buffer.from('n\n') },
  ]);
  assert.equal(readFileSync(join(w.ws, 'keep.txt'), 'utf8'), 'k2\n');
  assert.equal(readFileSync(join(w.ws, 'dir-to-file'), 'utf8'), 'now a file\n');
  assert.equal(existsSync(join(w.ws, 'a')), false, 'an emptied directory is gone');
  assert.equal(readFileSync(join(w.ws, 'new', 'deep', 'er.txt'), 'utf8'), 'n\n');
  writeFileSync(join(w.ws, 'ignored.log'), 'x');
  assert.throws(() => applyRoomFiles(w.ws, [], [{ path: 'ignored.log', mode: 0o644, data: Buffer.from('y') }]), /something that git ignores is already there/);
  assert.throws(() => applyRoomFiles(w.ws, [], [{ path: 'x/.git/config', mode: 0o644, data: Buffer.from('y') }]), /".git" component/);
  assert.equal(gitNameProblem('src/ok.ts'), null);
  assert.equal(gitNameProblem('.gitignore'), null, '.gitignore is a normal file');
  assert.equal(gitNameProblem('.github/x.yml'), null);
});

test('the argument syntax round-trips and the rooms block is a valid project runner', () => {
  const b = buildRoomsProfile({ launcherPath: LAUNCHER, closure: CLOSURE, priceInputUsdPerMTok: 3, priceOutputUsdPerMTok: 15, routes: [{ method: 'POST', path: '/v1/messages', billable: true }, { method: 'GET', path: '/v1/models', billable: false }], upstream: { protocol: 'https:', host: 'gateway.example', port: 8443 }, platform: 'linux' });
  assert.ok(b.ok);
  const back = parseRoomsArgs(b.value.runner.args.slice(1));
  assert.ok(back.ok);
  assert.deepEqual(back.config, b.value.config);
  assert.deepEqual(renderRoomsArgs(back.config), b.value.runner.args.slice(1));
});

test('a tag image is refused before anything starts, with the commands that pin it (review #3, L4)', async () => {
  const w = await world();
  await makeWorktree(w);
  for (const over of [{ image: 'arcfactory-rooms-maker:local' }, { gateImage: 'node:22-alpine' }]) {
    const out = await w.run({ argv: w.argv(over) });
    assert.equal(out.code, 1);
    assert.match(out.stderr, /is a tag, which can be rebuilt or repointed without changing this profile or the boundary receipt, so the launcher will not run it/);
    assert.match(out.stderr, /--resolve-images/);
  }
  assert.equal(w.fake.verbs().includes('create'), false);
  assert.equal(w.proxies.length, 0);
});

test('a pinned id that docker reports differently is refused', async () => {
  const w = await world();
  await makeWorktree(w);
  w.fake.ids.set(ROOM_IMAGE_ID, `sha256:${'d'.repeat(64)}`);
  const out = await w.run();
  assert.equal(out.code, 1);
  assert.match(out.stderr, /is not the image this profile pinned, so nothing was started/);
  assert.equal(w.fake.verbs().includes('create'), false);
});
