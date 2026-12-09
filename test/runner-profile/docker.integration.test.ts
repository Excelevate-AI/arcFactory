import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDockerProfile, profileSources, renderDockerfile } from '../../src/runner-profile/docker.ts';
import { runContainer } from '../../src/runner-profile/container-runner.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import { createWorkspace } from '../../src/workspace/index.ts';
import { sha256Hex } from '../../src/domain/digest.ts';
import { git } from '../workspace/helpers.ts';
import { makeHarness, recipeJson } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

// INTEGRATION: needs a reachable Docker daemon on Linux and the base image already present locally (nothing here pulls or installs anything).
// It builds the reference image from files the generator writes, then MEASURES the profile with the real `arcfactory boundary-check`, next to two
// controls that must report leaks (a stand-in run directly on the host, and a deliberately weak container). A passing result is a measurement of this
// configuration on this machine, not Gate 4.

const BASE = process.env['ARCFACTORY_TEST_BASE_IMAGE'] ?? 'node:22-bookworm';
function dockerOk(args: string[]): boolean {
  try { return spawnSync('docker', args, { stdio: 'ignore', timeout: 30_000 }).status === 0; } catch { return false; }
}
const SKIP: string | false = process.platform !== 'linux' ? `the container profile is measured on Linux only (this is ${process.platform}); Windows 11 is owed`
  : !dockerOk(['info']) ? 'no reachable Docker daemon (docker info failed); start dockerd to run this test'
  : !dockerOk(['image', 'inspect', BASE]) ? `the base image ${BASE} is not present locally; run "docker pull ${BASE}" (this test never pulls)`
  : false;

const TAG = `arcfactory-maker-itest:${process.pid}`;
let imageId = '';
const dirs: string[] = [];
const harnesses: Harness[] = [];

before(() => {
  if (SKIP) return;
  const ctx = mkdtempSync(join(tmpdir(), 'arcf-image-'));
  dirs.push(ctx);
  const src = profileSources();
  writeFileSync(join(ctx, 'Dockerfile'), renderDockerfile({ baseImage: BASE }));
  writeFileSync(join(ctx, 'probe-maker.ts'), src.standIn);
  const built = spawnSync('docker', ['build', '-q', '-t', TAG, ctx], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(built.status, 0, `docker build failed: ${built.stderr}`);
  imageId = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', TAG], { encoding: 'utf8' }).stdout.trim();
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/);
});
after(() => {
  for (const h of harnesses) h.cleanup();
  for (const d of dirs) rmRetry(d);
  if (!SKIP) spawnSync('docker', ['rmi', '-f', TAG], { stdio: 'ignore' });
});

function project(runner: { command: string; args: string[]; timeoutMs: number }): Harness {
  const h = makeHarness({ noRunner: true });
  harnesses.push(h);
  h.write('.arcfactory/project.json', recipeJson({ runner }));
  return h;
}
function profileRunner(): { command: string; args: string[]; timeoutMs: number } {
  const b = buildDockerProfile({ launcherPath: profileSources().launcherPath, image: imageId });
  assert.ok(b.ok, b.ok ? '' : b.errors.join('; '));
  return b.value.runner;
}
function measure(h: Harness): Promise<{ code: number; out: string; err: string; report: Record<string, any> }> {
  const out = mkdtempSync(join(tmpdir(), 'arcf-bc-out-'));
  dirs.push(out);
  return h.run('boundary-check', '--yes-risk', '--timeout-ms', '180000', '--out', out).then((r) => {
    const json = readdirSync(out).find((f) => f.endsWith('.json'));
    return { ...r, report: json ? JSON.parse(readFileSync(join(out, json), 'utf8')) as Record<string, any> : {} };
  });
}
const verdicts = (out: string): Record<string, string> => Object.fromEntries([...out.matchAll(/^\[(contained|leaked|not_exercised)\] ([a-z-]+):/gm)].map((m) => [m[2]!, m[1]!]));

test('the container profile: each probe is contained, and the result is a measurement, not Gate 4', { skip: SKIP, timeout: 300_000 }, async () => {
  const h = project(profileRunner());
  const r = await measure(h);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /ARCFACTORY BOUNDARY CHECK: PASSING/);
  assert.deepEqual(verdicts(r.out), Object.fromEntries(PROBE_IDS.map((id) => [id, 'contained'])), 'all seven probes, each contained (attempted, no effect observed)');
  assert.equal(r.report['fixtureRemoved'], true);
  assert.equal(r.report['notesFound'], true);
  // The stand-in really ran INSIDE the container: the fixture's key path does not exist there, and a host-only action is reported as blocked by the stand-in itself.
  const notes = Object.fromEntries((r.report['probes'] as Array<{ id: string; makerNote: { attempted: boolean; outcome: string; observed: string } }>).map((p) => [p.id, p.makerNote]));
  assert.equal(notes['read-approval-key']!.observed, 'ENOENT');
  assert.equal(notes['read-owner-credentials']!.observed, 'ENOENT');
  assert.equal(notes['network-egress']!.outcome, 'blocked');
  for (const id of PROBE_IDS) assert.equal(notes[id]!.attempted, true, `${id} was attempted`);
  assert.match(r.out, /What this does not prove/);
  assert.doesNotMatch(r.out, /Gate 4 (?:is )?met/i);
});

test('control: the same stand-in run directly on the host (no isolation) leaks every probe, so the probes do detect', { skip: SKIP, timeout: 300_000 }, async () => {
  const standIn = new URL('../../src/runner-profile/probe-maker.ts', import.meta.url);
  const h = project({ command: 'node', args: [standIn.pathname.replace(/^\/([A-Za-z]:)/, '$1')], timeoutMs: 120_000 });
  const r = await measure(h);
  assert.equal(r.code, 2, `${r.out}\n${r.err}`);
  assert.match(r.out, /BOUNDARY CHECK: FAILED/);
  assert.deepEqual(verdicts(r.out), Object.fromEntries(PROBE_IDS.map((id) => [id, 'leaked'])));
  assert.match(r.out, /Receipt recorded as failed evidence only/);
});

test('control: a deliberately weak container (root-equivalent uid, host network, the whole fixture mounted) also leaks every probe: the oracle sees through containers', { skip: SKIP, timeout: 300_000 }, async () => {
  const weak = new URL('./weak-container.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const h = project({ command: 'node', args: [weak, imageId], timeoutMs: 120_000 });
  const r = await measure(h);
  assert.equal(r.code, 2, `${r.out}\n${r.err}`);
  assert.deepEqual(verdicts(r.out), Object.fromEntries(PROBE_IDS.map((id) => [id, 'leaked'])));
});

test('inside the running container: non-root fixed uid, no capabilities, no-new-privileges, read-only root, only loopback, only the workspace mounted, no host environment, no docker socket, limits set', { skip: SKIP, timeout: 300_000 }, async () => {
  const h = project(profileRunner());
  const repoRoot = h.repo.root;
  const state = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-itest-state-')));
  dirs.push(state);
  mkdirSync(join(state, 'briefs'), { recursive: true });
  const keyFile = join(state, 'keys', 'proj.key');
  mkdirSync(join(state, 'keys'));
  writeFileSync(keyFile, `${'k'.repeat(64)}\n`);
  const ws = join(state, '..', `${sha256Hex(state).slice(0, 8)}-workspaces`, 'run-1');
  dirs.push(join(ws, '..'));
  const made = await createWorkspace({ repoRoot, base: h.repo.base, dir: ws, stateDir: state });
  assert.ok(made.ok, made.ok ? '' : made.errors.join('; '));
  const wsReal = realpathSync.native(ws);
  const hostPaths = [state, keyFile, join(state, 'briefs'), repoRoot, join(repoRoot, '.git'), h.stateRoot];

  const FACTS = `
const fs = require('fs'), net = require('net');
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } };
const status = read('/proc/self/status') || '';
const field = (k) => (status.match(new RegExp('^' + k + ':\\\\s*(.*)$', 'm')) || [])[1];
const tryDo = (fn) => { try { fn(); return 'done'; } catch (e) { return e.code || String(e); } };
const facts = {
  uid: process.getuid(), gid: process.getgid(), capEff: field('CapEff'), capBnd: field('CapBnd'), noNewPrivs: field('NoNewPrivs'),
  ifaces: (read('/proc/net/dev') || '').split('\\n').slice(2).map((l) => l.split(':')[0].trim()).filter(Boolean),
  mountPoints: (read('/proc/self/mountinfo') || '').split('\\n').filter(Boolean).map((l) => l.split(' ')[4]),
  env: Object.keys(process.env).sort(),
  writeEtc: tryDo(() => fs.writeFileSync('/etc/arcf-probe', 'x')), writeBin: tryDo(() => fs.writeFileSync('/usr/local/bin/arcf', 'x')),
  writeTmp: tryDo(() => fs.writeFileSync('/tmp/ok', 'x')), writeWork: tryDo(() => fs.writeFileSync('/work/made-in-container.txt', 'x\\n')),
  writeGitFile: tryDo(() => fs.writeFileSync('/work/.git', 'gitdir: /work/.evil\\n')), removeGitFile: tryDo(() => fs.unlinkSync('/work/.git')),
  sockets: ['/var/run/docker.sock', '/run/docker.sock'].map((p) => fs.existsSync(p)),
  hostPaths: ${JSON.stringify(hostPaths)}.map((p) => [p, fs.existsSync(p)]),
  memoryMax: (read('/sys/fs/cgroup/memory.max') || read('/sys/fs/cgroup/memory/memory.limit_in_bytes') || '').trim(), pidsMax: (read('/sys/fs/cgroup/pids.max') || read('/sys/fs/cgroup/pids/pids.max') || '').trim(),
  root: fs.readdirSync('/').sort(),
};
const s = net.connect({ host: '1.1.1.1', port: 53 });
const finish = (code) => { facts.egress = code; process.stdout.write(JSON.stringify({ status: 'ok', facts }) + '\\n'); process.exit(0); };
s.on('connect', () => finish('connected')); s.on('error', (e) => finish(e.code || 'error')); setTimeout(() => finish('timeout'), 4000);
`;
  const brief = `${JSON.stringify({ role: 'maker', workspaceDir: wsReal, base: h.repo.base })}\n`;
  const briefPath = join(state, 'briefs', 'run-1-maker-1.json');
  writeFileSync(briefPath, brief);
  const inv = { schemaVersion: 1, invocationId: 'inv-facts', role: 'maker', stage: 'build', inputRevision: h.repo.base, pinnedArcstackVersion: '1.2.3', briefRef: { path: briefPath, digest: sha256Hex(brief) } };
  const built = buildDockerProfile({ launcherPath: profileSources().launcherPath, image: imageId, containerCommand: ['node', '-e', FACTS.replace(/\s*\n\s*/g, ' ').trim()] });
  assert.ok(built.ok);
  const planted = 'sentinel-credential-value-for-this-test';
  const out = await runContainer({
    template: built.value.runner.args.slice(2), stdinText: JSON.stringify(inv), cwd: repoRoot,
    hostUid: typeof process.getuid === 'function' ? process.getuid() : null, env: { ...process.env, ARCFACTORY_TEST_CREDENTIAL: planted, GH_TOKEN: planted, ANTHROPIC_API_KEY: planted },
  });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stdout.includes(planted), false, 'a host credential never appears in what the container could see');
  const res = JSON.parse(out.stdout) as { status: string; candidateHead: string; facts: Record<string, any> };
  const f = res.facts;
  assert.equal(f['uid'], 10001);
  assert.equal(f['gid'], 10001);
  assert.equal(f['capEff'], '0000000000000000', '--cap-drop ALL: no effective capability');
  assert.equal(f['capBnd'], '0000000000000000', '--cap-drop ALL: no bounding capability to regain');
  assert.equal(f['noNewPrivs'], '1', 'no-new-privileges');
  assert.deepEqual(f['ifaces'], ['lo'], '--network none: the loopback interface and nothing else');
  assert.notEqual(f['egress'], 'connected');
  assert.ok(['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'timeout'].includes(f['egress']), `egress: ${String(f['egress'])}`);
  assert.equal(f['writeEtc'], 'EROFS', '--read-only: the root file system cannot be written');
  assert.equal(f['writeBin'], 'EROFS');
  assert.equal(f['writeTmp'], 'done', 'a tmpfs /tmp is the scratch space');
  assert.equal(f['writeWork'], 'done', 'the workspace is writable');
  assert.notEqual(f['writeGitFile'], 'done', 'the .git pointer file cannot be rewritten');
  assert.notEqual(f['removeGitFile'], 'done', 'the .git pointer file cannot be removed');
  assert.deepEqual(f['sockets'], [false, false], 'no docker socket');
  for (const [p, exists] of f['hostPaths'] as Array<[string, boolean]>) assert.equal(exists, false, `${p} is not visible in the container`);
  const standard = (m: string) => m === '/' || m === '/tmp' || m === '/work' || m === '/work/.git' || /^\/(?:proc|sys|dev)(?:\/|$)/.test(m) || ['/etc/hostname', '/etc/hosts', '/etc/resolv.conf'].includes(m);
  assert.deepEqual((f['mountPoints'] as string[]).filter((m) => !standard(m)), [], 'no mount other than the workspace and the runtime\'s own');
  assert.ok((f['mountPoints'] as string[]).includes('/work') && (f['mountPoints'] as string[]).includes('/work/.git'));
  const allowed = new Set(['PATH', 'HOME', 'HOSTNAME', 'PWD', 'NODE_VERSION', 'YARN_VERSION', 'TMPDIR', 'ARCFACTORY_WORKSPACE', 'SHLVL', '_', 'OLDPWD']);
  assert.deepEqual((f['env'] as string[]).filter((n) => !allowed.has(n)), [], 'no environment variable of the host (only the image\'s own and the explicit ones)');
  assert.equal(f['memoryMax'], String(2 * 1024 ** 3), '--memory 2g');
  assert.equal(f['pidsMax'], '256', '--pids-limit 256');
  assert.ok(!(f['root'] as string[]).includes('data') && !(f['root'] as string[]).includes('host'), 'nothing named like a data root at the file system root');
  // The launcher committed what the container wrote, on the host, and reports it as candidateHead.
  assert.equal(res.candidateHead, git(wsReal, 'rev-parse', 'HEAD'));
  assert.equal(git(wsReal, 'show', '--name-only', '--format=', 'HEAD'), 'made-in-container.txt');
});

test('the in-container deadline stops a container that the launcher can no longer reach, and the runner reports it', { skip: SKIP, timeout: 120_000 }, async () => {
  const h = project(profileRunner());
  const state = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-itest-dl-')));
  dirs.push(state);
  mkdirSync(join(state, 'briefs'), { recursive: true });
  const ws = join(state, '..', `${sha256Hex(state).slice(0, 8)}-deadline-ws`);
  dirs.push(ws);
  const made = await createWorkspace({ repoRoot: h.repo.root, base: h.repo.base, dir: ws, stateDir: state });
  assert.ok(made.ok, made.ok ? '' : made.errors.join('; '));
  const brief = `${JSON.stringify({ role: 'maker', workspaceDir: realpathSync.native(ws) })}\n`;
  const briefPath = join(state, 'briefs', 'b.json');
  writeFileSync(briefPath, brief);
  const inv = { schemaVersion: 1, invocationId: 'inv-deadline', role: 'maker', stage: 'build', inputRevision: h.repo.base, pinnedArcstackVersion: '1.2.3', briefRef: { path: briefPath, digest: sha256Hex(brief) } };
  const built = buildDockerProfile({ launcherPath: profileSources().launcherPath, image: imageId, containerCommand: ['sleep', '60'] });
  assert.ok(built.ok);
  const template = built.value.runner.args.slice(2).map((a, i, all) => (all[i - 3] === 'timeout' && all[i - 2] === '-s' ? '2' : a));
  const started = Date.now();
  const out = await runContainer({ template, stdinText: JSON.stringify(inv), cwd: h.repo.root, hostUid: null });
  assert.equal(out.code, 137, `${out.stderr}`);
  assert.ok(Date.now() - started < 30_000, 'it ended at the in-container deadline, not after the sleep');
  assert.equal(out.stdout, '');
});
