import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MAX_SCAN_BYTES, scanDirectory, scanFiles, shannonEntropy } from '../../src/secretscan/index.ts';
import type { ScanInput } from '../../src/secretscan/index.ts';
import { FAKE, rand, scan, tree } from './helpers.ts';

const SHAPES: Array<[string, () => string]> = [
  ['anthropic-api-key', FAKE.anthropic],
  ['openai-api-key', FAKE.openai],
  ['aws-access-key-id', FAKE.aws],
  ['github-token', FAKE.githubClassic],
  ['github-token', FAKE.githubOauth],
  ['github-token', FAKE.githubServer],
  ['github-token', FAKE.githubPat],
  ['stripe-live-key', FAKE.stripeLive],
  ['stripe-live-key', FAKE.stripeRestricted],
  ['slack-token', FAKE.slack],
  ['private-key-block', FAKE.pem],
  ['jwt', FAKE.jwt],
  ['bearer-token', FAKE.bearer],
  ['high-entropy-assignment', FAKE.entropy],
];

for (const [rule, make] of SHAPES) {
  test(`flags ${rule} with path, line, rule and digest, and never the raw value or a piece of it`, (t) => {
    const secret = make();
    const r = scan(t, { 'src/config.js': `// header\nconst x = 1;\nconst v = \`${secret}\`;\n` });
    const f = r.findings.find((x) => x.ruleId === rule);
    assert.ok(f, JSON.stringify(r.findings));
    assert.equal(f.path, 'src/config.js');
    assert.equal(f.line, 3);
    assert.match(f.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(f).sort(), ['digest', 'line', 'path', 'ruleId']);
    const raw = JSON.stringify(r);
    assert.ok(!raw.includes(secret));
    // No window of the random part of the secret, down to eight characters, appears in the report.
    const tail = secret.replace(/\n-----END.*$/s, '').slice(-32);
    for (let i = 0; i + 8 <= tail.length; i++) assert.ok(!raw.includes(tail.slice(i, i + 8)), `window ${i}`);
  });
}

test('a secret is not echoed even when the report is stringified with its own error-ish fields', (t) => {
  const secret = FAKE.anthropic();
  const r = scan(t, { 'a.txt': `k=${secret}\n` });
  const everything = JSON.stringify(r) + String(Object.values(r.findings[0]!)) + JSON.stringify(Object.entries(r));
  assert.ok(!everything.includes(secret.slice(10)));
});

test('scans binary files for signatures too', (t) => {
  const secret = FAKE.aws();
  const r = scan(t, { 'blob.bin': Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(secret), Buffer.from([0, 255])]) });
  assert.ok(r.findings.map((f) => f.ruleId).includes('aws-access-key-id'));
});

test('decodes UTF-16 text (BOM, and BOM-less PowerShell output) before matching', (t) => {
  const secret = FAKE.githubClassic();
  const line = `token: ${secret}\r\n`;
  const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(line, 'utf16le')]);
  const noBom = Buffer.from(`# a long enough ascii header so the alternating NUL pattern is clear\r\n${line}`, 'utf16le');
  const r = scan(t, { 'a.txt': withBom, 'b.txt': noBom });
  assert.deepEqual(r.findings.filter((f) => f.ruleId === 'github-token').map((f) => f.path), ['a.txt', 'b.txt']);
});

test('line numbers are right in CRLF files', (t) => {
  const r = scan(t, { 'a.txt': `one\r\ntwo\r\nk=${FAKE.stripeLive()}\r\n` });
  assert.equal(r.findings.find((f) => f.ruleId === 'stripe-live-key')!.line, 3);
});

test('does not flag ordinary code, low-entropy placeholders, or non-secret hashes', (t) => {
  const r = scan(t, {
    'src/a.ts': [
      "const password = 'changeme';",
      'const apiKey = process.env.ANTHROPIC_API_KEY;',
      "const token = '${TOKEN}';",
      "const digest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';",
      "headers.authorization = 'Bearer ' + token;",
      "const secret = 'xxxxxxxxxxxxxxxxxxxxxxxx';",
      "const url = 'https://example.com/path?x=1';",
    ].join('\n'),
    'README.md': '# Docs\nSet `ANTHROPIC_API_KEY=` in your shell.\n',
  });
  assert.deepEqual(r.findings, []);
});

test('suppresses exactly the allowlisted finding digest and nothing else', (t) => {
  const d = tree(t, { 'a.js': `const a = "${FAKE.githubClassic()}";\nconst b = "${FAKE.githubClassic()}";\n` });
  const first = scanDirectory(d.dir, d.paths);
  assert.equal(first.findings.length, 2);
  const allowed = scanDirectory(d.dir, d.paths, { allowlist: [first.findings[0]!.digest.toUpperCase()] });
  assert.deepEqual(allowed.findings, [first.findings[1]]);
  assert.equal(allowed.suppressed, 1);
});

test('gives a stable digest for the same secret at the same path and a new digest when it moves', (t) => {
  const s = FAKE.stripeLive();
  const a = scan(t, { 'x.js': `k="${s}"\n` }).findings[0]!.digest;
  const b = scan(t, { 'x.js': `\n\nk="${s}"\n` }).findings[0]!.digest;
  const c = scan(t, { 'y.js': `k="${s}"\n` }).findings[0]!.digest;
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a, createHash('sha256').update(`stripe-live-key\0x.js\0${s}`).digest('hex'));
});

test('treats a file it cannot fully scan as a finding (fail closed)', () => {
  const r = scanFiles([{ path: 'huge.dat', content: new Uint8Array(0) }, { path: 'big.dat', unscannable: 'oversize' }, { path: 'gone.dat', unscannable: 'unreadable' }]);
  assert.deepEqual(r.findings.map((f) => [f.path, f.ruleId, f.line]), [['big.dat', 'unscannable-file', 0], ['gone.dat', 'unscannable-file', 0]]);
  assert.equal(r.filesScanned, 3);
});

test('an input over the size limit is refused without being scanned, from memory or from disk', (t) => {
  const huge = Buffer.alloc(MAX_SCAN_BYTES + 1, 65);
  assert.deepEqual(scanFiles([{ path: 'h.dat', content: huge }]).findings.map((f) => f.ruleId), ['unscannable-file']);
  const r = scan(t, { 'huge.dat': huge });
  assert.deepEqual(r.findings.map((f) => f.ruleId), ['unscannable-file']);
});

test('on disk, a missing file, an absolute path, a path that climbs out, a backslash path and an empty segment are findings and are never read', (t) => {
  const d = tree(t, { 'ok.txt': 'fine\n' });
  const outside = tree(t, { 'secret.txt': `k=${FAKE.anthropic()}\n` });
  const paths = ['ok.txt', 'missing.txt', `${outside.dir}/secret.txt`, '../secret.txt', 'sub\\x.txt', 'a//b.txt', ''];
  const r = scanDirectory(d.dir, paths);
  assert.deepEqual(r.findings.map((f) => f.ruleId), paths.slice(1).map(() => 'unscannable-file'));
  assert.equal(r.filesScanned, 7);
});

test('computes Shannon entropy', () => {
  assert.equal(shannonEntropy('aaaa'), 0);
  assert.equal(shannonEntropy(''), 0);
  assert.ok(Math.abs(shannonEntropy('abcd') - 2) < 1e-10);
});

test('is deterministic: the same files give the same report whatever the input order, and run to run', () => {
  const inputs: ScanInput[] = [
    { path: 'z/last.js', content: Buffer.from(`a="${FAKE.githubClassic()}"\nb="${FAKE.stripeLive()}"\n`) },
    { path: 'a/first.env', content: Buffer.from('X=1\n') },
    { path: 'm/mid.txt', content: Buffer.from(`${FAKE.aws()} and ${FAKE.slack()}\n`) },
    { path: 'gone.bin', unscannable: 'unreadable' },
  ];
  const a = scanFiles(inputs);
  assert.deepEqual(scanFiles([...inputs].reverse()), a);
  assert.deepEqual(scanFiles(inputs), a);
  assert.deepEqual(a.findings.map((f) => f.path), [...a.findings.map((f) => f.path)].sort());
  assert.ok(a.findings.length >= 5);
});

test('flags tracked sensitive file names', (t) => {
  for (const p of ['.env', '.env.local', '.env.production', 'config/.env.staging', 'server.pem', 'tls/private.key', 'cert.p12', 'cert.pfx', 'id_rsa', '.ssh/id_rsa.pub', 'id_ed25519', 'id_ecdsa', 'gcp/credentials.json']) {
    assert.ok(scan(t, { [p]: 'harmless\n' }).findings.map((f) => f.ruleId).includes('sensitive-filename'), p);
  }
});

test('allows look-alike names, and still scans the contents of an allowed .env.example', (t) => {
  for (const p of ['.env.example', '.env.sample', '.env.template', 'docs/env.md', 'keys.ts', 'credentials.ts', 'monkey.json']) {
    assert.deepEqual(scan(t, { [p]: 'A=\nB=\n' }).findings, [], p);
  }
  assert.ok(scan(t, { '.env.example': `ANTHROPIC_API_KEY=${FAKE.anthropic()}\n` }).findings.map((f) => f.ruleId).includes('anthropic-api-key'));
});

test('flags .npmrc and .pypirc files that hold a token, allows token-free ones', (t) => {
  for (const [p, body] of [
    ['.npmrc', `//registry.npmjs.org/:_authToken=${rand(36)}\n`],
    ['.npmrc', `_auth=${rand(24)}\n`],
    ['.pypirc', `[pypi]\nusername = __token__\npassword = ${rand(40)}\n`],
  ] as const) assert.ok(scan(t, { [p]: body }).findings.map((f) => f.ruleId).includes('registry-credentials-file'), p);
  for (const [p, body] of [['.npmrc', 'registry=https://registry.npmjs.org/\nsave-exact=true\n'], ['.pypirc', '[distutils]\nindex-servers = pypi\n']] as const) {
    assert.deepEqual(scan(t, { [p]: body }).findings, [], p);
  }
});
