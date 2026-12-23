// The doctor line for the rooms runner profile: silent for other runners, and for the rooms runner one `rooms-profile` item that says what is and is not usable
// without ever showing the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { runDoctor } from '../../src/doctor/index.ts';
import type { DoctorProbes, DoctorReport } from '../../src/doctor/index.ts';
import { buildRoomsProfile } from '../../src/runner-profile/rooms.ts';
import { closureDigest } from '../../src/runner-profile/rooms-config.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';

const LAUNCHER = new URL('../../src/runner-profile/rooms-runner.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SECRET = 'sk-ant-api03-DOCTOR-TEST-NOT-A-REAL-KEY-0123456789';
const ROOM_ID = `sha256:${'a'.repeat(64)}`;
const GATE_ID = `sha256:${'b'.repeat(64)}`;
const item = (r: DoctorReport) => r.items.find((i) => i.id === 'rooms-profile');

function runner(over: Partial<Parameters<typeof buildRoomsProfile>[0]> = {}) {
  const b = buildRoomsProfile({ launcherPath: LAUNCHER, closure: closureDigest(LAUNCHER), platform: 'linux', priceInputUsdPerMTok: 1, priceOutputUsdPerMTok: 2, keyEnv: 'ARCF_DOCTOR_KEY', image: ROOM_ID, gateImage: GATE_ID, ...over });
  assert.ok(b.ok, b.ok ? '' : b.errors.join('; '));
  return b.value;
}
const probes = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({ ...GOOD_PROBES, probeDocker: async () => ({ version: '29.9.3' }), probeDockerImage: async () => true, ...over });
async function doctor(sb: ReturnType<typeof sandbox>, rec: Record<string, unknown>, p: DoctorProbes, env: Record<string, string | undefined> = {}, platform = 'linux') {
  sb.write('.arcfactory/project.json', recipeText(rec));
  return runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: p, platform, env: { PATH: dirname(process.execPath), ...env } });
}

test('a project on another runner (or none) gets no rooms line and docker is never asked', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  let asked = 0;
  const p = probes({ probeDocker: async () => { asked += 1; return null; }, probeDockerImage: async () => { asked += 1; return false; } });
  assert.equal(item(await doctor(sb, {}, p)), undefined);
  assert.equal(item(await doctor(sb, { runner: { command: 'node', args: ['/x/container-runner.ts', '--', 'run'] } }, p)), undefined);
  assert.equal(asked, 0);
});

test('docker present, both images present, key set and the launcher pin current: ok, and the key value is never in the message', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const r = await doctor(sb, { runner: runner().runner }, probes(), { ARCF_DOCTOR_KEY: SECRET });
  const i = item(r)!;
  assert.equal(i.status, 'ok');
  assert.equal(i.stage, 'runner');
  assert.match(i.message, /docker 29\.9\.3/);
  assert.match(i.message, /room image sha256:a{64} present/);
  assert.match(i.message, /gate image sha256:b{64} present/);
  assert.match(i.message, /key variable ARCF_DOCTOR_KEY set \(value not shown\)/);
  assert.match(i.message, /launcher pin current/);
  assert.match(i.message, /UNVERIFIED/);
  assert.equal(i.blocksMaker, undefined);
  assert.ok(!JSON.stringify(r).includes(SECRET), 'the key value appears nowhere in the report');
});

test('each missing precondition is named, status is warn with one repair, nothing blocks maker admission', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const rec = { runner: runner().runner };
  const noDocker = await doctor(sb, rec, probes({ probeDocker: async () => null }), { ARCF_DOCTOR_KEY: SECRET });
  assert.equal(item(noDocker)!.status, 'warn');
  assert.match(item(noDocker)!.message, /docker is not reachable/);
  assert.doesNotMatch(item(noDocker)!.message, /image .* (present|is not present)/, 'images are not asked about when there is no daemon');

  const noImage = await doctor(sb, rec, probes({ probeDockerImage: async (img) => img !== ROOM_ID }), { ARCF_DOCTOR_KEY: SECRET });
  assert.match(item(noImage)!.message, /room image sha256:a{64} is not present locally \(nothing here pulls/);
  assert.match(item(noImage)!.message, /gate image sha256:b{64} present/);

  for (const [env, re] of [[{}, /key variable ARCF_DOCTOR_KEY is not set/], [{ ARCF_DOCTOR_KEY: '' }, /not set/], [{ ARCF_DOCTOR_KEY: 'short' }, /set but is not a usable key \(the value is not shown\)/]] as const) {
    const r = await doctor(sb, rec, probes(), env);
    assert.equal(item(r)!.status, 'warn');
    assert.match(item(r)!.message, re);
    assert.ok(!JSON.stringify(r).includes('short') || /not shown/.test(item(r)!.message));
    assert.ok(item(r)!.repair);
  }

  const stale = await doctor(sb, { runner: runner({ closure: 'a'.repeat(64) }).runner }, probes(), { ARCF_DOCTOR_KEY: SECRET });
  assert.match(item(stale)!.message, /no longer matches the --closure pin/);
  assert.ok(!JSON.stringify(stale).includes(SECRET));
  for (const r of [noDocker, noImage, stale]) assert.equal(item(r)!.blocksMaker, undefined);
  // Other items in this bare sandbox may stop admission (no required check); the rooms line is never one of them.
  assert.equal(noDocker.items.filter((i) => i.blocksMaker === true && i.id === 'rooms-profile').length, 0);
});

test('a rooms launcher with arguments the launcher would refuse is reported as invalid, with the regenerate repair', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const bad = { command: 'node', args: [LAUNCHER, '--spend-cap-usd', '5', '--bogus', 'x', '--', 'node'] };
  const r = await doctor(sb, { runner: bad }, probes(), { ARCF_DOCTOR_KEY: SECRET });
  assert.equal(item(r)!.status, 'warn');
  assert.match(item(r)!.message, /arguments are not valid/);
  assert.match(item(r)!.repair ?? '', /arcfactory runner-profile rooms/);
});

test('on a platform other than linux the line says it was measured on Linux only', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const r = await doctor(sb, { runner: runner({ platform: 'win32' }).runner }, probes(), { ARCF_DOCTOR_KEY: SECRET }, 'win32');
  assert.match(item(r)!.message, /measured on Linux only; this is win32/);
});

// The real probes against the real docker CLI, where there is one. They ask local questions only and never pull.
let dockerUp = false;
try { execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore', timeout: 10_000 }); dockerUp = true; } catch { /* no docker here */ }
test('the default probes answer for a missing image and a reachable daemon without pulling', { skip: dockerUp ? false : 'no docker daemon is reachable here' }, async () => {
  const { defaultProbes } = await import('../../src/doctor/probes.ts');
  const up = await defaultProbes.probeDocker(process.env);
  assert.ok(up && /^\d+\./.test(up.version), JSON.stringify(up));
  assert.equal(await defaultProbes.probeDockerImage('arcfactory-doctor-absent-image:0', process.env), false);
  assert.equal(await defaultProbes.probeDockerImage('--all', process.env), false, 'an image reference that looks like a flag is not read as one');
});

test('a tag image makes the profile not usable here, because the launcher will refuse it; a pinned one is fine (review #3, L4)', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  for (const over of [{ image: 'arcfactory-rooms-maker:local' }, { gateImage: 'node:22-alpine' }]) {
    const tagged = await doctor(sb, { runner: runner(over).runner }, probes(), { ARCF_DOCTOR_KEY: SECRET });
    assert.equal(item(tagged)!.status, 'warn');
    assert.match(item(tagged)!.message, /is a tag, so the launcher will refuse to run it/);
    assert.match(item(tagged)!.message, /--resolve-images/);
  }
  const pinned = await doctor(sb, { runner: runner().runner }, probes(), { ARCF_DOCTOR_KEY: SECRET });
  assert.equal(item(pinned)!.status, 'ok');
  assert.doesNotMatch(item(pinned)!.message, /is a tag/);
});
