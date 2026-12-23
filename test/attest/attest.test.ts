import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSigningKeyPair, signerFromPrivateKey } from '../../src/seal/index.ts';
import { PAYLOAD_TYPE, buildStatement, checkSubjects, pae, signStatement, verifyEnvelope } from '../../src/attest/index.ts';
import type { PacketJson } from '../../src/packet/index.ts';

const json = {
  projectId: 'p', slice: { id: 'S1' }, planRevision: 1, status: 'ready_for_owner_review', simulated: false, generatedAt: '2026-12-23T10:00:00.000Z',
  candidate: { head: 'a'.repeat(40), base: 'b'.repeat(40) }, boundary: { verified: false, simulated: false },
  checked: [{ kind: 'check', what: 'unit', result: 'pass', source: 's' }], notChecked: [{ kind: 'boundary', what: 'boundary', state: 'unverified', why: 'no receipt' }],
} as unknown as PacketJson;
const JSON_TEXT = '{"a":1}\n';
const MD = '# packet\n';

test('PAE matches the DSSE v1.0.2 test vector', () => {
  assert.equal(pae('http://example.com/HelloWorld', Buffer.from('hello world')).toString('utf8'), 'DSSEv1 29 http://example.com/HelloWorld 11 hello world');
});

test('a signed statement verifies, names the candidate and the packet digests, and carries no SLSA claim', () => {
  const pair = generateSigningKeyPair();
  const signer = signerFromPrivateKey(pair.privateKeyPem);
  const env = signStatement(buildStatement(json, JSON_TEXT, MD), signer);
  assert.equal(env.payloadType, PAYLOAD_TYPE);
  assert.equal(env.signatures[0]!.keyid, signer.keyId);
  const v = verifyEnvelope(JSON.stringify(env), pair.publicKeyPem);
  assert.ok(v.ok);
  assert.equal(v.statement._type, 'https://in-toto.io/Statement/v1');
  assert.deepEqual(v.statement.subject[0], { name: 'candidate', digest: { gitCommit: 'a'.repeat(40) } });
  assert.deepEqual(checkSubjects(v.statement, { 'proof-packet.json': JSON_TEXT, 'proof-packet.md': MD }), []);
  assert.match(JSON.stringify(v.statement.predicate), /not a SLSA Provenance/);
  assert.doesNotMatch(v.statement.predicateType, /slsa\.dev/);
});

test('a wrong key, a changed payload, a changed type and changed packet files are all refused', () => {
  const pair = generateSigningKeyPair();
  const other = generateSigningKeyPair();
  const env = signStatement(buildStatement(json, JSON_TEXT, MD), signerFromPrivateKey(pair.privateKeyPem));
  assert.equal(verifyEnvelope(JSON.stringify(env), other.publicKeyPem).ok, false, 'wrong key');
  const forged = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString().replace('ready_for_owner_review', 'accepted')).toString('base64') };
  assert.equal(verifyEnvelope(JSON.stringify(forged), pair.publicKeyPem).ok, false, 'edited payload');
  assert.equal(verifyEnvelope(JSON.stringify({ ...env, payloadType: 'application/json' }), pair.publicKeyPem).ok, false, 'type is signed');
  assert.equal(verifyEnvelope(JSON.stringify({ ...env, signatures: [] }), pair.publicKeyPem).ok, false, 'no signature');
  assert.equal(verifyEnvelope('nope', pair.publicKeyPem).ok, false);
  const v = verifyEnvelope(JSON.stringify(env), pair.publicKeyPem);
  assert.ok(v.ok);
  assert.equal(checkSubjects(v.statement, { 'proof-packet.json': '{"a":2}\n', 'proof-packet.md': MD }).length, 1);
});
