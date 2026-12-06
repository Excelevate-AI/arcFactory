import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../../src/packet/index.ts';

test('redact masks an AWS access key and reports the kind and count', () => {
  const r = redact('deploy with AKIAIOSFODNN7EXAMPLE now');
  assert.equal(r.text, 'deploy with [REDACTED:aws-key] now');
  assert.equal(r.count, 1);
  assert.deepEqual(r.kinds, ['aws-key']);
});

test('redact masks GitHub tokens, sk- keys and Bearer tokens', () => {
  const gh = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const sk = 'sk-proj-Zx9Qw8Er7Ty6Ui5Op4As3Df2';
  const bearer = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop';
  const r = redact(`${gh} and ${sk}\n${bearer}`);
  assert.equal(r.text, '[REDACTED:github-token] and [REDACTED:api-key]\nAuthorization: [REDACTED:bearer-token]');
  assert.equal(r.count, 3);
  assert.deepEqual(r.kinds, ['api-key', 'bearer-token', 'github-token']);
});

test('redact masks password/token/secret assignment values but keeps the key name', () => {
  const r = redact('password=hunter2hunter2 and "api_key": "abc123xyz" and DB_SECRET: s3cr3t!');
  assert.equal(
    r.text,
    'password=[REDACTED:credential] and "api_key": "[REDACTED:credential]" and DB_SECRET: [REDACTED:credential]',
  );
  assert.equal(r.count, 3);
});

test('redact masks whole PEM blocks, including a truncated one', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\nZm9vYmFy\n-----END RSA PRIVATE KEY-----';
  assert.equal(redact(`before\n${pem}\nafter`).text, 'before\n[REDACTED:private-key]\nafter');
  assert.equal(redact('log: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg').text, 'log: [REDACTED:private-key]');
});

test('redact masks emails only when configured', () => {
  const text = 'owner is richard@example.com';
  assert.equal(redact(text).text, text);
  const r = redact(text, { emails: true });
  assert.equal(r.text, 'owner is [REDACTED:email]');
  assert.deepEqual(r.kinds, ['email']);
});

test('redact leaves ordinary text and git digests alone and is idempotent', () => {
  const plain = 'Bearer authentication is described; commit 3f2a9c1d4e5b6a7f8091a2b3c4d5e6f708192a3b';
  assert.deepEqual(redact(plain), { text: plain, count: 0, kinds: [] });
  const once = redact('token=abcdef123456').text;
  assert.deepEqual(redact(once), { text: once, count: 0, kinds: [] });
});
