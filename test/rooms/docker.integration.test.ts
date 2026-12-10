import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCredentialProxy } from '../../src/credproxy/proxy.ts';
import { HardenedContainerDriver } from '../../src/rooms/container-driver.ts';
import { runCommand } from '../../src/rooms/exec.ts';
import { rmRetry } from '../rm-retry.ts';

// INTEGRATION: a real Docker daemon on Linux and an image that is ALREADY present locally. Nothing here pulls an image, builds one, or leaves a
// container or network behind (every object carries a unique label, and `after` sweeps it and then checks nothing is left).
// What it measures is this driver's options against this daemon on this host. It is not Gate 4 and says nothing about escapes or other hosts.

const IMAGE = process.env['ARCFACTORY_TEST_ROOM_IMAGE'] ?? 'node:22-alpine';
function docker(args: string[]): { ok: boolean; out: string } {
  try {
    const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
  } catch { return { ok: false, out: '' }; }
}
const SKIP: string | false = process.platform !== 'linux' ? `the room driver is measured on Linux only (this is ${process.platform}); Windows 11 is owed`
  : !docker(['info']).ok ? 'no reachable Docker daemon (docker info failed); nothing was started'
  : !docker(['image', 'inspect', IMAGE]).ok ? `the image ${IMAGE} is not present locally; run "docker pull ${IMAGE}" (this test never pulls)`
  : false;

const LABEL_VALUE = `itest-${process.pid}-${randomBytes(3).toString('hex')}`;
const driver = new HardenedContainerDriver({ runner: runCommand, labels: { 'arcfactory.test': LABEL_VALUE }, dockerTimeoutMs: 60_000 });
const dirs: string[] = [];
const leftovers = (): string => {
  const f = ['--filter', `label=arcfactory.test=${LABEL_VALUE}`];
  return [docker(['ps', '-a', '-q', ...f]).out, docker(['network', 'ls', '-q', ...f]).out].join('').trim();
};
after(async () => {
  if (SKIP) return;
  await driver.sweep('arcfactory.test', LABEL_VALUE);
  for (const d of dirs) rmRetry(d);
  assert.equal(leftovers(), '', 'no container or network is left behind');
});

const NO_ROUTE = `const s=require('net').connect({host:process.argv[1],port:Number(process.argv[2]),timeout:3000});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log('FAILED '+e.code);process.exit(0)});s.on('timeout',()=>{console.log('FAILED TIMEOUT');process.exit(0)})`;

test('a real room: hardened options hold on this daemon, files cross only by copy, and the egress path carries a session token, never the key', { skip: SKIP, timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'arcf-room-it-'));
  dirs.push(root);
  const canary = `CANARY-${randomBytes(6).toString('hex')}`;
  process.env['ARCFACTORY_ROOM_CANARY'] = canary; // a host variable that must not reach a room
  const sh = async (h: Parameters<typeof driver.run>[0], script: string, user?: string) => driver.run(h, ['sh', '-c', script], { timeoutMs: 60_000, ...(user ? { user } : {}) });

  // ---- an offline room ----
  const room = await driver.create({ role: 'builder', image: IMAGE });
  try {
    const ins = await driver.inspect(room);
    assert.deepEqual([ins.networkMode, ins.privileged, ins.capDrop, ins.mounts, ins.binds], ['none', false, ['ALL'], [], null], 'no network, no privilege, no mount, no bind');
    assert.ok(ins.securityOpt.includes('no-new-privileges'));
    assert.equal(ins.memory, 2 * 1024 ** 3);
    assert.equal(ins.pidsLimit, 256);
    assert.ok(!ins.env.some((e) => e.includes(canary)), 'a host variable never reaches the room');

    const st = await sh(room, 'grep -E "^(CapEff|CapBnd|NoNewPrivs):" /proc/self/status');
    assert.match(st.stdout, /CapEff:\s+0000000000000000/);
    assert.match(st.stdout, /CapBnd:\s+0000000000000000/);
    assert.match(st.stdout, /NoNewPrivs:\s+1/);
    assert.equal((await sh(room, 'ls /var/run/docker.sock /run/docker.sock 2>&1; echo done')).stdout.includes('No such file'), true, 'no docker socket in the room');
    const nets = await sh(room, 'ls /sys/class/net');
    assert.deepEqual(nets.stdout.trim().split(/\s+/), ['lo'], 'loopback only');
    const out = await driver.run(room, ['node', '-e', NO_ROUTE, '1.1.1.1', '53'], { timeoutMs: 30_000 });
    assert.match(out.stdout, /^FAILED /, 'no way out');
    assert.equal((await driver.run(room, ['sh', '-c', 'echo "$ARCFACTORY_ROOM_CANARY|$ARCFACTORY_ROOM_ROLE"'], { timeoutMs: 30_000 })).stdout.trim(), '|builder');
    assert.notEqual((await sh(room, 'cat /etc/shadow >/dev/null 2>&1', '1000')).exitCode, 0, 'a non-root user cannot read root-only files');
    assert.notEqual((await sh(room, 'touch /proc/sys/kernel/hostname', '0')).exitCode, 0, 'root in the room has no capability');

    // files cross only by copy, byte for byte, CRLF included
    const src = join(root, 'in');
    mkdirSync(join(src, 'sub'), { recursive: true });
    writeFileSync(join(src, 'sub', 'a.txt'), 'one\r\ntwo\n');
    await driver.copyIn(room, src, '/tmp/work');
    assert.equal((await driver.run(room, ['cat', '/tmp/work/sub/a.txt'], { timeoutMs: 30_000 })).stdout, 'one\r\ntwo\n');
    assert.equal((await sh(room, 'echo made > /tmp/work/sub/b.txt && ln -s /etc/passwd /tmp/work/sub/link')).exitCode, 0);
    const outDir = join(root, 'out');
    await assert.rejects(driver.copyOut(room, '/tmp/work/sub', outDir), /symlink, junction, or special file/, 'a link made by the room is refused and the copy deleted');
    await sh(room, 'rm /tmp/work/sub/link');
    await driver.copyOut(room, '/tmp/work/sub', outDir);
    assert.equal(readFileSync(join(outDir, 'b.txt'), 'utf8'), 'made\n');
    assert.equal(readFileSync(join(outDir, 'a.txt'), 'utf8'), 'one\r\ntwo\n');
  } finally {
    await driver.destroy(room);
  }
  assert.equal(await driver.exists(room), false);

  // ---- a room with egress: the only way out is the gate, then the proxy, which holds the key ----
  const gateway = docker(['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}}{{end}}']).out;
  assert.match(gateway, /^\d+\.\d+\.\d+\.\d+$/, 'the default bridge has a gateway address the proxy can listen on');
  const REAL_KEY = `sk-real-${randomBytes(12).toString('hex')}`;
  const received: IncomingHttpHeaders[] = [];
  const upstream = createServer((req, res) => {
    received.push(req.headers);
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5 } }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const proxy = await startCredentialProxy({
    allowlist: { model: ['api.anthropic.com'], packages: [] }, spendCapUsd: 5, priceUsdPerMTok: { input: 3, output: 15 },
    credential: { header: 'x-api-key', value: REAL_KEY }, listenHost: gateway,
    upstream: { protocol: 'http:', host: '127.0.0.1', port: (upstream.address() as AddressInfo).port },
  });
  const token = proxy.issueToken('builder');
  const egressRoom = await driver.create({ role: 'builder', image: IMAGE, egress: { proxyPort: proxy.port, token } });
  try {
    const ins = await driver.inspect(egressRoom);
    assert.equal(ins.networkMode, egressRoom.network);
    assert.ok(ins.env.includes(`ANTHROPIC_AUTH_TOKEN=${token}`));
    assert.ok(!ins.env.some((e) => e.includes(REAL_KEY)), 'the real key is not in the room environment');
    const net = docker(['network', 'inspect', egressRoom.network!, '--format', '{{.Internal}}']).out;
    assert.equal(net, 'true', 'the room network is internal');
    const direct = await driver.run(egressRoom, ['node', '-e', NO_ROUTE, '1.1.1.1', '53'], { timeoutMs: 30_000 });
    assert.match(direct.stdout, /^FAILED /, 'a room with egress still cannot reach the internet directly');
    const toHost = await driver.run(egressRoom, ['node', '-e', NO_ROUTE, gateway, String(proxy.port)], { timeoutMs: 30_000 });
    assert.match(toHost.stdout, /^FAILED /, 'a room cannot reach the host proxy port directly, only through the gate');
    const call = `const http=require('http');const r=http.request({host:'af-egress',port:3128,method:'POST',path:'/v1/messages',headers:{'x-api-key':process.env.ANTHROPIC_AUTH_TOKEN,'content-type':'application/json'}},res=>{let b='';res.on('data',d=>b+=d).on('end',()=>console.log(JSON.stringify({status:res.statusCode,body:b,headers:res.headers})))});r.on('error',e=>{console.log('ERR '+e.message)});r.end('{}')`;
    const ok = await driver.run(egressRoom, ['node', '-e', call], { timeoutMs: 60_000 });
    const seen = JSON.parse(ok.stdout) as { status: number; body: string };
    assert.equal(seen.status, 200, ok.stdout + ok.stderr);
    assert.equal(received.length, 1);
    assert.equal(received[0]!['x-api-key'], REAL_KEY, 'the proxy added the real key on the host side');
    assert.ok(!ok.stdout.includes(REAL_KEY) && !ok.stderr.includes(REAL_KEY), 'the room never saw the key');
    assert.ok(!JSON.stringify(proxy.events).includes(REAL_KEY));
    proxy.revokeToken(token);
    const after = await driver.run(egressRoom, ['node', '-e', call], { timeoutMs: 60_000 });
    assert.equal((JSON.parse(after.stdout) as { status: number }).status, 407, 'a revoked token stops working at once');
    assert.equal(received.length, 1);
  } finally {
    await driver.destroy(egressRoom);
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
  assert.equal(leftovers(), '', 'rooms, gates and networks are all gone');
});
