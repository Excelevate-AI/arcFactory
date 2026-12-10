import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { join } from 'node:path';
import {
  ensureSigningKeys, generateSigningKeyPair, keyIdOf, loadPublicKey, loadSigner, loadSigningKey, PUBLIC_KEY_FILE, SEALED_KEY_FILE,
  SealError, verifyBytes, verifyValue, writeSealedKey,
} from '../../src/seal/index.ts';
import type { CommandRunner } from '../../src/seal/index.ts';
import { tempDir } from './helpers.ts';

// The acl mode is real here: a real file in a temp directory. Its protection is file permissions only, and their strength differs
// by OS (POSIX mode 0600, or a verified single-owner DACL on Windows); a root user or a same-user process defeats it on any of them.
const aclOpts = (dir: string) => ({ dir, mode: 'acl' as const, account: 'proj-1' });

test('ensureSigningKeys creates the pair once, then reuses it and never rotates', async (t) => {
  const dir = tempDir(t);
  const first = await ensureSigningKeys(aclOpts(dir));
  assert.equal(first.created, true);
  assert.equal(first.mode, 'acl');
  assert.match(first.keyId, /^[0-9a-f]{64}$/);
  assert.deepEqual(readdirSync(dir).sort(), [PUBLIC_KEY_FILE, SEALED_KEY_FILE].sort());
  const pubBefore = readFileSync(join(dir, PUBLIC_KEY_FILE), 'utf8');
  const sealedBefore = readFileSync(join(dir, SEALED_KEY_FILE), 'utf8');
  const second = await ensureSigningKeys(aclOpts(dir));
  assert.deepEqual(second, { created: false, mode: 'acl', keyId: first.keyId });
  assert.equal(readFileSync(join(dir, PUBLIC_KEY_FILE), 'utf8'), pubBefore);
  assert.equal(readFileSync(join(dir, SEALED_KEY_FILE), 'utf8'), sealedBefore);
  assert.equal(keyIdOf(loadPublicKey(dir)), first.keyId);
});

test('a half-present pair fails closed and is not regenerated', async (t) => {
  for (const keep of [PUBLIC_KEY_FILE, SEALED_KEY_FILE]) {
    const dir = tempDir(t);
    await ensureSigningKeys(aclOpts(dir));
    const other = keep === PUBLIC_KEY_FILE ? SEALED_KEY_FILE : PUBLIC_KEY_FILE;
    rmSync(join(dir, other));
    const before = readFileSync(join(dir, keep), 'utf8');
    await assert.rejects(ensureSigningKeys(aclOpts(dir)), (e) => e instanceof SealError && /incomplete/.test(e.message));
    assert.equal(readFileSync(join(dir, keep), 'utf8'), before);
    assert.equal(existsSync(join(dir, other)), false);
  }
});

test('a signature made with the loaded signer verifies under the stored public key; tampering and a wrong key do not', async (t) => {
  const dir = tempDir(t);
  const { keyId } = await ensureSigningKeys(aclOpts(dir));
  const signer = await loadSigner(aclOpts(dir));
  assert.equal(signer.keyId, keyId);
  const pub = loadPublicKey(dir);
  const payload = { run: 'r1', verdict: 'pass', n: 3 };
  const sig = signer.signValue(payload, 'arcfactory.test/1');
  assert.equal(verifyValue(payload, sig, pub, 'arcfactory.test/1'), true);
  assert.equal(verifyValue({ ...payload, verdict: 'fail' }, sig, pub, 'arcfactory.test/1'), false);
  assert.equal(verifyValue(payload, sig, generateSigningKeyPair().publicKeyPem, 'arcfactory.test/1'), false);
  const bytes = Buffer.from('payload');
  assert.equal(verifyBytes(bytes, signer.signBytes(bytes), pub), true);
});

test('the sealed private key must match the stored public key', async (t) => {
  const dir = tempDir(t);
  await ensureSigningKeys(aclOpts(dir));
  // Swap in a different (valid) private key under the same seal.
  const other = generateSigningKeyPair();
  await writeSealedKey(join(dir, SEALED_KEY_FILE), other.privateKeyPem, aclOpts(dir));
  await assert.rejects(loadSigningKey(aclOpts(dir)), /does not match the stored public key/);
  await assert.rejects(loadSigner(aclOpts(dir)), /does not match/);
  // A valid seal around something that is not a key.
  await writeSealedKey(join(dir, SEALED_KEY_FILE), 'not a key at all', aclOpts(dir));
  await assert.rejects(loadSigningKey(aclOpts(dir)), (e) => e instanceof SealError && /not a valid key/.test(e.message) && !e.message.includes('not a key at all'));
});

test('loading with no public key fails closed', async (t) => {
  await assert.rejects(loadSigner(aclOpts(tempDir(t))), /no public key found/);
  assert.throws(() => loadPublicKey(tempDir(t)), SealError);
});

test('a seal that cannot be read back removes what it wrote and publishes no public key', async (t) => {
  const dir = tempDir(t);
  // Every Windows tool reports success, but DPAPI "protects" to something that does not unprotect to the original.
  let n = 0;
  const lying: CommandRunner = async (cmd, args) => {
    const name = cmd.split(/[\\/]/).pop()!.toLowerCase();
    if (name === 'whoami.exe') return { code: 0, stdout: '"h\\u","S-1-5-21-1-2-3-1001"\n', stderr: '' };
    if (name === 'icacls.exe') { writeFileSync(args[2]!, Buffer.from('x\r\nD:PAI(A;;FA;;;S-1-5-21-1-2-3-1001)\r\n', 'utf16le')); return { code: 0, stdout: '', stderr: '' }; }
    const script = Buffer.from(args[args.length - 1] ?? '', 'base64').toString('utf16le');
    if (script.includes('SetAccessRuleProtection')) return { code: 0, stdout: 'D:P(A;;FA;;;S-1-5-21-1-2-3-1001)', stderr: '' };
    n++;
    return { code: 0, stdout: Buffer.from(`wrong-${n}`).toString('base64'), stderr: '' };
  };
  await assert.rejects(ensureSigningKeys({ dir, mode: 'dpapi', account: 'proj-1', platform: 'win32', runner: lying }), /round-trip self-test/);
  assert.deepEqual(readdirSync(dir), []);
});

test('the keys printed by the store, in results, errors and an inspected signer, never include the private key', async (t) => {
  const dir = tempDir(t);
  const result = await ensureSigningKeys(aclOpts(dir));
  const signer = await loadSigner(aclOpts(dir));
  const pem = (await loadSigningKey(aclOpts(dir))).privateKeyPem;
  const body = pem.split('\n')[1]!;
  for (const shown of [JSON.stringify(result), JSON.stringify(signer), inspect(signer, { showHidden: true, depth: 4 }), readFileSync(join(dir, PUBLIC_KEY_FILE), 'utf8')]) {
    assert.ok(!shown.includes(body) && !shown.includes('PRIVATE KEY'));
  }
});
