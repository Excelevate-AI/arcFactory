import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { inspect } from 'node:util';
import { generateSigningKeyPair, keyIdOf, PUBLIC_KEY_FILE, SEALED_KEY_FILE, writeSealedKey } from '../../src/seal/index.ts';
import type { CommandRunner } from '../../src/seal/index.ts';
import { signingKeyTrust } from '../../src/domain/signingScheme.ts';
import { ed25519MacOf, initSigningKey, inspectSigningKey, loadEd25519Signer, openEd25519Keys, sealAccount, signingKeyDir, verifyEd25519Mac } from '../../src/store/index.ts';
import { clock, createEd25519, project, SEAL, T0 } from './helpers.ts';

const creationRecords = (p: ReturnType<typeof project>) => p.events().filter((e) => e.type === 'signing.key.created');
const privateBody = (pem: string): string => pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');

test('keys init creates the pair once, records only public facts, and never rotates or re-creates', async (t) => {
  const p = project(t);
  const dir = signingKeyDir({ stateDir: p.stateDir });
  const before = inspectSigningKey({ stateDir: p.stateDir });
  assert.ok(before.ok);
  assert.equal(before.value.trust.state, 'none');
  assert.equal(existsSync(dir), false, 'inspecting creates nothing');
  const first = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL });
  assert.ok(first.ok && first.value.kind === 'created');
  assert.deepEqual(readdirSync(dir).sort(), [PUBLIC_KEY_FILE, SEALED_KEY_FILE].sort());
  const sealed = readFileSync(path.join(dir, SEALED_KEY_FILE));
  const pub = readFileSync(path.join(dir, PUBLIC_KEY_FILE));
  const again = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL });
  assert.ok(again.ok && again.value.kind === 'unchanged');
  assert.equal(again.value.kind === 'unchanged' && again.value.keyId, first.value.kind === 'created' && first.value.keyId);
  assert.deepEqual(readFileSync(path.join(dir, SEALED_KEY_FILE)), sealed, 'the sealed key is byte-identical: no rotation');
  assert.deepEqual(readFileSync(path.join(dir, PUBLIC_KEY_FILE)), pub);
  const records = creationRecords(p);
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]!.data).sort(), ['createdAt', 'createdBy', 'keyId', 'mode']);
  assert.equal(records[0]!.data['mode'], 'acl');
  // The log and every outcome carry no private material.
  const body = privateBody(Buffer.from(JSON.parse(sealed.toString('utf8')).pem, 'base64').toString('utf8'));
  assert.ok(body.length > 20);
  assert.ok(!readFileSync(path.join(p.stateDir, 'events.jsonl'), 'utf8').includes(body));
  for (const o of [first, again]) assert.ok(!inspect(o, { depth: 8 }).includes(body) && !JSON.stringify(o).includes('PRIVATE KEY'));
  // Sealed key files are owner-only where the platform has modes.
  if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, SEALED_KEY_FILE)).mode & 0o777, 0o600, 'POSIX modes are not asserted on Windows');
});

test('a key pair that exists but was not recorded is refused: never adopted, never replaced, never deleted', async (t) => {
  const p = project(t);
  const dir = signingKeyDir({ stateDir: p.stateDir });
  mkdirSync(dir, { recursive: true });
  const foreign = generateSigningKeyPair();
  await writeSealedKey(path.join(dir, SEALED_KEY_FILE), foreign.privateKeyPem, { mode: 'acl', account: sealAccount(p.stateDir) });
  writeFileSync(path.join(dir, PUBLIC_KEY_FILE), foreign.publicKeyPem);
  const before = [readFileSync(path.join(dir, SEALED_KEY_FILE)), readFileSync(path.join(dir, PUBLIC_KEY_FILE))];
  const r = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL });
  assert.ok(r.ok && r.value.kind === 'refused', JSON.stringify(r));
  assert.match(r.ok && r.value.kind === 'refused' ? r.value.reason : '', /was not created by arcfactory keys init/);
  assert.deepEqual([readFileSync(path.join(dir, SEALED_KEY_FILE)), readFileSync(path.join(dir, PUBLIC_KEY_FILE))], before);
  assert.deepEqual(creationRecords(p), [], 'nothing was recorded for it');
  // It cannot sign either.
  const load = await loadEd25519Signer({ stateDir: p.stateDir, seal: SEAL });
  assert.equal(load.ok, false);
  assert.equal(openEd25519Keys({ stateDir: p.stateDir }).keyIds.length, 0);
});

test('an incomplete pair (one file) is refused and left as it is', async (t) => {
  for (const keep of [PUBLIC_KEY_FILE, SEALED_KEY_FILE]) {
    const p = project(t);
    await createEd25519(p);
    const dir = signingKeyDir({ stateDir: p.stateDir });
    rmSync(path.join(dir, keep === PUBLIC_KEY_FILE ? SEALED_KEY_FILE : PUBLIC_KEY_FILE));
    if (keep === SEALED_KEY_FILE) rmSync(path.join(p.stateDir, 'events.jsonl'));
    const before = readFileSync(path.join(dir, keep));
    const r = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL });
    assert.ok(r.ok && r.value.kind === 'refused', `${keep}: ${JSON.stringify(r)}`);
    assert.deepEqual(readFileSync(path.join(dir, keep)), before);
    assert.equal(readdirSync(dir).length, 1);
  }
});

test('a crash between sealing and publishing the public key is repaired, but only for a key a creation record names', async (t) => {
  const p = project(t);
  const { keyId } = await createEd25519(p);
  const dir = signingKeyDir({ stateDir: p.stateDir });
  rmSync(path.join(dir, PUBLIC_KEY_FILE));
  const r = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL });
  assert.ok(r.ok && r.value.kind === 'created' && r.value.keyId === keyId);
  assert.equal(keyIdOf(readFileSync(path.join(dir, PUBLIC_KEY_FILE), 'utf8')), keyId);
  assert.equal(creationRecords(p).length, 1, 'no second record');
});

test('concurrent keys init does not fork the key: exactly one pair is made, and the public key belongs to the sealed key', async (t) => {
  const p = project(t);
  const results = await Promise.all(Array.from({ length: 8 }, () => initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL })));
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  const kinds = results.map((r) => (r.ok ? r.value.kind : 'error')).sort();
  assert.deepEqual(kinds, ['created', ...Array(7).fill('unchanged')]);
  const ids = new Set(results.map((r) => (r.ok && r.value.kind !== 'refused' ? r.value.keyId : '')));
  assert.equal(ids.size, 1);
  assert.equal(creationRecords(p).length, 1);
  const loaded = await loadEd25519Signer({ stateDir: p.stateDir, seal: SEAL });
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.errors.join('; '));
  assert.equal(loaded.value.keyId, [...ids][0]);
  const mac = ed25519MacOf(loaded.value.signer, { a: 1 });
  assert.equal(openEd25519Keys({ stateDir: p.stateDir }).verify({ a: 1 }, mac), true, 'the published public key verifies what the sealed key signs');
  assert.equal(existsSync(`${signingKeyDir({ stateDir: p.stateDir })}.lock`), false, 'the lock is released');
});

test('concurrent keys init from separate processes does not fork the key either', async (t) => {
  const p = project(t);
  const script = path.join(p.root, 'init-child.mjs');
  const storeUrl = pathToFileURL(path.resolve('src/store/index.ts')).href;
  writeFileSync(script, `
    import { initSigningKey } from ${JSON.stringify(storeUrl)};
    const r = await initSigningKey({ stateDir: process.argv[2], clock: { now: () => new Date(${JSON.stringify(T0)}) }, seal: { mode: 'acl' } });
    process.stdout.write(JSON.stringify(r.ok ? { kind: r.value.kind, keyId: r.value.keyId ?? null } : { error: r.errors }));
  `);
  const run = () => new Promise<{ kind?: string; keyId?: string; error?: string[] }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, p.stateDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => { if (code !== 0) reject(new Error(`child exit ${code}: ${err}`)); else resolve(JSON.parse(out) as { kind?: string; keyId?: string }); });
  });
  const results = await Promise.all([run(), run(), run(), run()]);
  assert.deepEqual(results.map((r) => r.kind).sort(), ['created', 'unchanged', 'unchanged', 'unchanged'], JSON.stringify(results));
  assert.equal(new Set(results.map((r) => r.keyId)).size, 1);
  assert.equal(creationRecords(p).length, 1);
  const loaded = await loadEd25519Signer({ stateDir: p.stateDir, seal: SEAL });
  assert.ok(loaded.ok);
  assert.equal(loaded.value.keyId, results[0]!.keyId);
});

test('a stale lock fails closed with a message that names it, and creates nothing', async (t) => {
  const p = project(t);
  const dir = signingKeyDir({ stateDir: p.stateDir });
  mkdirSync(`${dir}.lock`, { recursive: true });
  const r = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL }, 150);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(' '), /holds .*\.lock/);
  assert.equal(existsSync(path.join(dir, PUBLIC_KEY_FILE)), false);
  assert.deepEqual(creationRecords(p), []);
});

test('a mode the platform cannot provide fails closed: no fallback to a weaker mode, no key, no record', async (t) => {
  const p = project(t);
  const never: CommandRunner = async () => { throw new Error('a runner must not be called'); };
  const noDefault = await initSigningKey({ stateDir: p.stateDir, clock, seal: { env: {}, platform: 'linux', runner: never } });
  assert.equal(noDefault.ok, false);
  assert.match(noDefault.ok ? '' : noDefault.errors.join(' '), /ARCFACTORY_KEY_MODE=acl/);
  const dpapiOnLinux = await initSigningKey({ stateDir: p.stateDir, clock, seal: { env: { ARCFACTORY_KEY_MODE: 'dpapi' }, platform: 'linux', runner: never } });
  assert.equal(dpapiOnLinux.ok, false);
  assert.deepEqual(creationRecords(p), []);
  assert.equal(existsSync(path.join(signingKeyDir({ stateDir: p.stateDir }), SEALED_KEY_FILE)), false);
});

/** A fake `security` CLI (the macOS Keychain). The real one is never called. */
function fakeSecurity(): { runner: CommandRunner; items: Map<string, string> } {
  const items = new Map<string, string>();
  const runner: CommandRunner = async (cmd, args, o) => {
    if (cmd !== 'security') return { code: 127, stdout: '', stderr: 'not found' };
    if (args[0] === '-i') {
      const m = /add-generic-password -U -s (\S+) -a (\S+) -w ([0-9a-f]+)/.exec(o?.input ?? '');
      if (!m) return { code: 1, stdout: '', stderr: 'bad input' };
      items.set(`${m[1]}/${m[2]}`, m[3]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    const v = items.get(`${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`);
    return v ? { code: 0, stdout: `${v}\n`, stderr: '' } : { code: 44, stdout: '', stderr: 'not found' };
  };
  return { runner, items };
}

test('keychain mode through an injected runner: the mode is recorded and later loads use it without being told', async (t) => {
  const p = project(t);
  const fake = fakeSecurity();
  const seal = { mode: 'keychain' as const, platform: 'darwin' as const, runner: fake.runner };
  const made = await initSigningKey({ stateDir: p.stateDir, clock, seal });
  assert.ok(made.ok && made.value.kind === 'created' && made.value.mode === 'keychain', JSON.stringify(made));
  assert.equal(fake.items.size, 1);
  assert.equal(creationRecords(p)[0]!.data['mode'], 'keychain');
  const sealedText = readFileSync(path.join(signingKeyDir({ stateDir: p.stateDir }), SEALED_KEY_FILE), 'utf8');
  assert.ok(!sealedText.includes('PRIVATE KEY') && JSON.parse(sealedText).mode === 'keychain');
  // No mode given: the sealed file names it.
  const loaded = await loadEd25519Signer({ stateDir: p.stateDir, seal: { platform: 'darwin', runner: fake.runner, env: {} } });
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.errors.join('; '));
  assert.equal(loaded.value.mode, 'keychain');
  assert.equal(verifyEd25519Mac({ x: 1 }, ed25519MacOf(loaded.value.signer, { x: 1 }), [loaded.value.publicKeyPem]), true);
  // The Keychain item gone: signing fails closed with a message that has no key material in it.
  fake.items.clear();
  const gone = await loadEd25519Signer({ stateDir: p.stateDir, seal: { platform: 'darwin', runner: fake.runner } });
  assert.equal(gone.ok, false);
  assert.ok(!(gone.ok ? '' : gone.errors.join(' ')).includes('PRIVATE'));
});

test('the unseal step names no key material when the sealed file is corrupted', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const file = path.join(signingKeyDir({ stateDir: p.stateDir }), SEALED_KEY_FILE);
  writeFileSync(file, JSON.stringify({ v: 1, mode: 'acl', pem: Buffer.from('-----BEGIN PRIVATE KEY-----\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\n-----END PRIVATE KEY-----\n').toString('base64') }));
  const r = await loadEd25519Signer({ stateDir: p.stateDir, seal: SEAL });
  assert.equal(r.ok, false);
  const text = r.ok ? '' : r.errors.join(' ');
  assert.ok(!text.includes('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo') && !text.includes('PRIVATE KEY'), text);
});

test('the key trust states: none, recorded, unrecorded, replaced', () => {
  const id = 'ab'.repeat(32);
  const ev = (keyId: string) => ({ seq: 1, ts: T0, type: 'signing.key.created' as const, runId: 'project-key', data: { keyId, mode: 'acl', createdBy: 'arcfactory', createdAt: T0 } });
  assert.equal(signingKeyTrust([], null).state, 'none');
  assert.equal(signingKeyTrust([ev(id)], id).state, 'recorded');
  assert.equal(signingKeyTrust([], id).state, 'unrecorded');
  assert.equal(signingKeyTrust([ev('cd'.repeat(32))], id).state, 'replaced');
  assert.equal(signingKeyTrust([{ ...ev(id), data: { ...ev(id).data, createdBy: 'someone' } }], id).state, 'unrecorded', 'only records arcfactory wrote count');
});
