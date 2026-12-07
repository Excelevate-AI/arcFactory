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

// ---- D13: secret shapes that used to pass through ----
for (const [name, text, secret] of [
  ['URL userinfo', 'DATABASE_URL=postgres://admin:hunter2hunter2@db.internal:5432/prod', 'hunter2hunter2'],
  ['URL userinfo (https, with emails on)', 'clone https://bob:s3cretpw@example.com/r.git', 's3cretpw'],
  ['Slack token', 'notify via xoxb-123456789012-abcdefABCDEF1234', 'xoxb-123456789012'],
  ['Stripe key outside keyword variables', 'STRIPE_KEY=sk_live_abcdefghijklmnop1234', 'sk_live_abcdefghijklmnop1234'],
  ['JWT', 'session eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'eyJhbGciOiJIUzI1NiIs'],
  ['Google API key', 'key AIzaSyA-1234567890abcdefghijklmnopqrstuv', 'AIzaSyA-1234567890'],
  ['Basic auth header', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
] as const) {
  test(`redact masks a ${name}`, () => {
    for (const emails of [false, true]) assert.ok(!redact(text, { emails }).text.includes(secret), redact(text, { emails }).text);
    assert.ok(redact(text).count >= 1);
  });
}

test('redact keeps the host of a URL whose userinfo it masks, and leaves credential-free URLs alone', () => {
  assert.equal(redact('see https://example.com/a?b=1 and git@github.com:o/r.git').text, 'see https://example.com/a?b=1 and git@github.com:o/r.git');
  assert.match(redact('postgres://admin:pw123456@db.internal/x').text, /@db\.internal\/x$/);
});

test('redact does not touch git SHAs, ordinary base64-ish text, the word "token" or "Basic" in prose', () => {
  const benign = [
    'commit 3f786850e387550fdab836ed7e6dc881de23001b merged',
    'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'The token is described in the docs; tokens are not shown.',
    'Basic configuration of the Basic Authentication feature is documented',
    'the id TWFuIGlzIGRpc3Rpbmd1aXNoZWQ is just text',
    'AIza is a prefix; xox is not a token; sk_live is a prefix',
    'eyJ alone and eyJhbGciOi.notajwt stay',
  ];
  for (const t of benign) assert.equal(redact(t).text, t);
});

test('the redaction rules are exported so other modules can reuse the same list', async () => {
  const mod = await import('../../src/packet/index.ts');
  assert.ok(Array.isArray(mod.REDACTION_RULES) && mod.REDACTION_RULES.length >= 10);
  for (const r of mod.REDACTION_RULES) assert.ok(r.pattern instanceof RegExp && typeof r.kind === 'string');
});

// ---- N14-N17: second-pass bypasses ----
test('N14: a password inside JSON that is itself inside a JSON string is masked, and the surrounding structure survives', () => {
  const inner = JSON.stringify({ user: 'a', password: 'hunter2-secret-value', ok: 1 });
  const out = redact(JSON.stringify({ log: inner })).text;
  assert.ok(!out.includes('hunter2'), out);
  assert.match(out, /\\"user\\":\\"a\\"/);
  assert.match(out, /\\"ok\\":1/);
});

test('N15: a quoted passphrase with spaces is masked to its closing quote; text after it is kept; single quotes, passphrase and empty values behave', () => {
  assert.equal(redact('db password="correct horse battery staple" retry').text, 'db password="[REDACTED:credential]" retry');
  assert.equal(redact("passphrase: 'two words' next").text, "passphrase: '[REDACTED:credential]' next");
  assert.equal(redact('password="" user="bob"').text, 'password="" user="bob"');
  const once = redact('password="correct horse"').text;
  assert.equal(redact(once).text, once, 'idempotent');
});

test('N16: a token soft-wrapped across two lines is masked wherever it was cut; a following ordinary word is not swallowed', () => {
  const gh = 'ghp_' + 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2';
  for (const cut of [8, 14, 25]) {
    const out = redact(`seen: ${gh.slice(0, cut)}\n  ${gh.slice(cut)}\nnext`).text;
    assert.ok(!out.includes(gh.slice(cut)) && !out.includes(gh.slice(0, cut)), `cut ${cut}: ${out}`);
    assert.match(out, /\nnext$/);
  }
  const sk = 'sk-proj-Zx9Qw8Er7Ty6Ui5Op4As3Df2';
  assert.equal(redact(`${sk}\nAuthorization header follows`).text, '[REDACTED:api-key]\nAuthorization header follows');
  assert.equal(redact('a line ending with ghp_\nand more words').text, 'a line ending with ghp_\nand more words');
});

test('N17: DB_PASS, PASS=, Authorization: Token and Cookie headers are masked; counters and prose that merely say pass are not', () => {
  for (const [line, secret] of [['DB_PASS=s3cr3t-value-123', 's3cr3t'], ['PASS=s3cr3t-value-123', 's3cr3t'], ['db.pass: s3cr3t-value-123', 's3cr3t'], ['Authorization: Token s3cr3t-value-123456', 's3cr3t'],
    ['Authorization: ApiKey s3cr3t-value-123456', 's3cr3t'], ['Cookie: session=s3cr3t-value-123456; theme=dark', 's3cr3t'], ['Set-Cookie: sid=s3cr3t-value-123456; HttpOnly', 's3cr3t'], ['AUTH_COOKIE=s3cr3t-value-123', 's3cr3t']] as const) {
    assert.ok(!redact(line).text.includes(secret), `${line} -> ${redact(line).text}`);
  }
  assert.equal(redact('Authorization: Token s3cr3t-value-123456').text, 'Authorization: [REDACTED:auth-header]');
  assert.equal(redact('Cookie: a=1; b=2').text, 'Cookie: [REDACTED:cookie]');
  for (const benign of ['tests_pass: 12', 'pass: true', 'PASS=1', 'bypass=cache', 'compass: north', 'passed=12 failed=0', 'pass_count: 3', 'Authorization header is required', 'the cookie banner appears', 'sh -c pass']) {
    assert.equal(redact(benign).text, benign, benign);
  }
  const idem = redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123').text;
  assert.equal(redact(idem).text, idem);
});
