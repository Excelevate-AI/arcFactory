import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { inspect } from 'node:util';
import { generateSigningKeyPair, keyIdOf, SealError, signBytes, signerFromPrivateKey, signValue, verifyBytes, verifyValue } from '../../src/seal/index.ts';

const { privateKeyPem, publicKeyPem } = generateSigningKeyPair();
const data = Buffer.from('{"task":"t-1","verdict":"pass"}', 'utf8');

test('generates PEM encoded Ed25519 keys', () => {
  assert.match(privateKeyPem, /BEGIN PRIVATE KEY/);
  assert.match(publicKeyPem, /BEGIN PUBLIC KEY/);
});

test('produces a 64-byte base64 signature that verifies', () => {
  const sig = signBytes(data, privateKeyPem);
  assert.equal(Buffer.from(sig, 'base64').length, 64);
  assert.equal(verifyBytes(data, sig, publicKeyPem), true);
});

test('a tampered payload fails verification, at every byte position', () => {
  const sig = signBytes(data, privateKeyPem);
  for (let i = 0; i < data.length; i++) {
    const tampered = Buffer.from(data);
    tampered[i] = (tampered[i]! ^ 0x01) & 0xff;
    assert.equal(verifyBytes(tampered, sig, publicKeyPem), false, `byte ${i}`);
  }
  assert.equal(verifyBytes(Buffer.concat([data, Buffer.from(' ')]), sig, publicKeyPem), false, 'appended byte');
  assert.equal(verifyBytes(data.subarray(0, data.length - 1), sig, publicKeyPem), false, 'truncated');
});

test('a tampered signature fails verification, at every byte position', () => {
  const raw = Buffer.from(signBytes(data, privateKeyPem), 'base64');
  for (let i = 0; i < raw.length; i++) {
    const t = Buffer.from(raw);
    t[i] = (t[i]! ^ 0x80) & 0xff;
    assert.equal(verifyBytes(data, t.toString('base64'), publicKeyPem), false, `signature byte ${i}`);
  }
});

test('a signature made by a different key does not verify (wrong key)', () => {
  const other = generateSigningKeyPair();
  assert.equal(verifyBytes(data, signBytes(data, other.privateKeyPem), publicKeyPem), false);
  assert.equal(verifyBytes(data, signBytes(data, privateKeyPem), other.publicKeyPem), false);
});

test('fails closed on a malformed signature', () => {
  for (const sig of ['', 'not base64!!', 'AAAA', '   ', 'A'.repeat(86) + '==', `${signBytes(data, privateKeyPem)}A`]) {
    assert.equal(verifyBytes(data, sig, publicKeyPem), false, JSON.stringify(sig));
  }
  assert.equal(verifyBytes(data, 42 as unknown as string, publicKeyPem), false);
});

test('fails closed on a malformed public key, and on a non-Ed25519 one', () => {
  const sig = signBytes(data, privateKeyPem);
  assert.equal(verifyBytes(data, sig, 'garbage'), false);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.equal(verifyBytes(data, sig, rsa), false);
});

test('signing with something that is not an Ed25519 private key throws a SealError that does not echo the key', () => {
  const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => signBytes(data, rsaPem), (e) => e instanceof SealError && /not Ed25519/.test(e.message) && !e.message.includes(rsaPem.split('\n')[1]!));
  const garbage = 'PRIVATE KEY-ish text hunter2hunter2hunter2hunter2';
  assert.throws(() => signBytes(data, garbage), (e) => e instanceof SealError && !e.message.includes('hunter2'));
});

test('derives a stable key id from the public key', () => {
  assert.match(keyIdOf(publicKeyPem), /^[0-9a-f]{64}$/);
  assert.equal(keyIdOf(publicKeyPem), keyIdOf(publicKeyPem));
  assert.notEqual(keyIdOf(generateSigningKeyPair().publicKeyPem), keyIdOf(publicKeyPem));
});

test('signValue and verifyValue: key order does not matter, any change to the value or the domain fails', () => {
  const payload = { id: 'a1', scope: 'slice:S1', n: 1, nested: { x: [1, 2] } };
  const sig = signValue(payload, privateKeyPem, 'arcfactory.test/1');
  assert.equal(verifyValue({ nested: { x: [1, 2] }, n: 1, scope: 'slice:S1', id: 'a1' }, sig, publicKeyPem, 'arcfactory.test/1'), true);
  assert.equal(verifyValue({ ...payload, n: 2 }, sig, publicKeyPem, 'arcfactory.test/1'), false, 'tampered payload');
  assert.equal(verifyValue({ ...payload, extra: true }, sig, publicKeyPem, 'arcfactory.test/1'), false, 'added field');
  assert.equal(verifyValue(payload, sig, publicKeyPem, 'arcfactory.test/2'), false, 'another domain');
  assert.equal(verifyValue(payload, sig, generateSigningKeyPair().publicKeyPem, 'arcfactory.test/1'), false, 'wrong key');
});

test('signValue refuses what canonical JSON refuses, and verifyValue says false for it', () => {
  for (const bad of [{ a: undefined }, { a: Number.NaN }, [1, undefined]]) {
    assert.throws(() => signValue(bad, privateKeyPem, 'd'), TypeError);
    assert.equal(verifyValue(bad, signValue({ a: 1 }, privateKeyPem, 'd'), publicKeyPem, 'd'), false);
  }
  const cyc: Record<string, unknown> = {};
  cyc.c = cyc;
  assert.throws(() => signValue(cyc, privateKeyPem, 'd'), TypeError);
  assert.throws(() => signValue({}, privateKeyPem, ''), SealError);
  assert.throws(() => signValue({}, privateKeyPem, 'a\nb'), SealError);
});

test('a Signer signs like the bare functions and exposes no private key anywhere it is printed', () => {
  const signer = signerFromPrivateKey(privateKeyPem);
  assert.equal(signer.keyId, keyIdOf(publicKeyPem));
  assert.equal(verifyBytes(data, signer.signBytes(data), publicKeyPem), true);
  assert.equal(verifyValue({ a: 1 }, signer.signValue({ a: 1 }, 'd'), publicKeyPem, 'd'), true);
  const body = privateKeyPem.split('\n')[1]!;
  for (const shown of [JSON.stringify(signer), inspect(signer, { depth: 5, showHidden: true }), String(signer), Object.keys(signer).join(',')]) {
    assert.ok(!shown.includes(body) && !shown.includes('PRIVATE KEY'), shown.slice(0, 80));
  }
});
