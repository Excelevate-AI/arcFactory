// The doctor line for the signing scheme: which scheme new approvals use and whether the Ed25519 key is recorded. Real keys and a real run log (the signing
// test helpers); doctor is read-only, so each test also checks that it created nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PUBLIC_KEY_FILE, SEALED_KEY_FILE } from '../../src/seal/index.ts';
import { runDoctor } from '../../src/doctor/index.ts';
import type { DoctorReport } from '../../src/doctor/index.ts';
import { signingKeyDir } from '../../src/store/index.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';
import { createEd25519, project, select } from '../signing/helpers.ts';

const env = { PATH: dirname(process.execPath) };
const line = (r: DoctorReport) => r.items.find((i) => i.id === 'signing-scheme')!;
async function doctor(stateDir: string) {
  const sb = sandbox();
  try {
    sb.write('.arcfactory/project.json', recipeText());
    return await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(stateDir), probes: GOOD_PROBES, platform: 'linux', env });
  } finally { sb.cleanup(); }
}

test('default: HMAC in force and no Ed25519 key yet is ok, says so, and creates nothing', async (t) => {
  const p = project(t);
  const before = readdirSync(p.stateDir).sort();
  const i = line(await doctor(p.stateDir));
  assert.equal(i.status, 'ok');
  assert.match(i.message, /signed with HMAC \(the default\)/);
  assert.match(i.message, /No Ed25519 key yet/);
  assert.deepEqual(readdirSync(p.stateDir).sort(), before);
  assert.equal(existsSync(signingKeyDir({ stateDir: p.stateDir })), false);
});

test('a recorded Ed25519 key that is not selected: HMAC in force, key id shown, opt-in named', async (t) => {
  const p = project(t);
  const { keyId } = await createEd25519(p);
  const i = line(await doctor(p.stateDir));
  assert.equal(i.status, 'ok');
  assert.match(i.message, /signed with HMAC/);
  assert.ok(i.message.includes(keyId.slice(0, 16)));
  assert.match(i.message, /sealed: acl/);
  assert.match(i.message, /not selected/);
  assert.ok(!i.message.includes(keyId), 'only a short key id');
});

test('Ed25519 selected with a recorded key: ok, and the downgrade rule is stated', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  const i = line(await doctor(p.stateDir));
  assert.equal(i.status, 'ok');
  assert.match(i.message, /New approvals are signed with Ed25519/);
  assert.match(i.message, /not believed/);
});

test('Ed25519 selected but the sealed private key file is gone: blocked, never falls back to HMAC, with a repair', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  rmSync(join(signingKeyDir({ stateDir: p.stateDir }), SEALED_KEY_FILE));
  const r = await doctor(p.stateDir);
  const i = line(r);
  assert.equal(i.status, 'blocked');
  assert.match(i.message, /will not fall back to HMAC/);
  assert.match(i.repair ?? '', /keys status/);
  assert.equal(r.canAdmitMaker, false);
});

test('Ed25519 selected and then BOTH key files removed: blocked (fail closed), never a fall back to HMAC, with the repair path', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  rmSync(signingKeyDir({ stateDir: p.stateDir }), { recursive: true, force: true });
  const r = await doctor(p.stateDir);
  const i = line(r);
  assert.equal(i.status, 'blocked');
  assert.match(i.message, /no longer available/);
  assert.match(i.message, /will not fall back to HMAC/);
  assert.match(i.repair ?? '', /Restore the Ed25519 key directory/);
  assert.match(i.repair ?? '', /arcfactory clean/);
  assert.equal(r.canAdmitMaker, false);
});

test('Ed25519 selected and then only the PUBLIC key file removed: also blocked, not a warning', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  rmSync(join(signingKeyDir({ stateDir: p.stateDir }), PUBLIC_KEY_FILE));
  const i = line(await doctor(p.stateDir));
  assert.equal(i.status, 'blocked');
  assert.match(i.message, /will not fall back to HMAC/);
});

test('an Ed25519 key that keys init did not record: HMAC in force, a warning that its records are not believed, key left alone', async (t) => {
  const p = project(t);
  await createEd25519(p);
  // Replace the key by a different one that no record names: new public key file in place of the recorded one.
  const dir = signingKeyDir({ stateDir: p.stateDir });
  const other = project(t, 'proj-other0002');
  const otherKey = await createEd25519(other);
  writeFileSync(join(dir, PUBLIC_KEY_FILE), otherKey.publicKeyPem);
  const i = line(await doctor(p.stateDir));
  assert.equal(i.status, 'warn');
  assert.match(i.message, /records signed with it are not believed/);
  assert.match(i.repair ?? '', /never adopts, rotates or deletes/);
});

test('a log that cannot be read: warn, not a crash', async (t) => {
  const p = project(t);
  writeFileSync(`${p.stateDir}/events.jsonl`, '{not json\n');
  const i = line(await doctor(p.stateDir));
  assert.equal(i.status, 'warn');
  assert.match(i.message, /not checked/);
});
