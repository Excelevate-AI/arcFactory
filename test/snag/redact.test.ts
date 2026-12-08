import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSnagText } from '../../src/snag/index.ts';

const gone = (input: string, secret: string, opts?: Parameters<typeof redactSnagText>[1]) => {
  const r = redactSnagText(input, opts);
  assert.ok(!r.text.includes(secret), `"${secret}" survived in: ${r.text}`);
  assert.ok(r.redactions > 0, `no redaction counted for: ${input}`);
  return r;
};

test('tokens of known shapes are masked', () => {
  const tokens = [
    `ghp_${'a1B2c3D4e5F6g7H8i9J0'.repeat(2)}`,
    `github_pat_${'A1b2C3d4E5f6G7h8I9j0K1l2'}`,
    `sk-ant-api03-${'Zz9Yy8Xx7Ww6Vv5Uu4'}`,
    'AKIAIOSFODNN7EXAMPLE',
    `xoxb-${'1234567890'}-abcdefghij`,
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r',
    `AIza${'SyA-1234567890abcdefghijklmnopqrstu'}`,
  ];
  for (const t of tokens) gone(`enroll failed after I used ${t} for the call`, t);
});

test('credential assignments, headers and flags are masked, the key name stays', () => {
  const a = gone('exported API_TOKEN=hunter2hunter2 then ran init', 'hunter2hunter2');
  assert.match(a.text, /API_TOKEN=\[REDACTED:credential\]/);
  gone('password: "correct horse battery staple" was rejected', 'correct horse');
  gone('curl -H "Authorization: Bearer abcdef0123456789abcdef0123" http://x', 'abcdef0123456789abcdef0123');
  const flag = gone('arcfactory approve w-1 --token s3cr3tvalue --as Me', 's3cr3tvalue');
  assert.match(flag.text, /--token \[REDACTED:credential-flag\] --as Me/);
  gone('run --api-key=zzzz9999 now', 'zzzz9999');
  gone('git clone https://bob:pa55w0rd@example.com/r.git failed', 'pa55w0rd');
  gone('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----', 'MIIEvQIBADANBgkq');
});

test('email addresses are masked', () => {
  gone('the doctor said contact alice@example.com about it', 'alice@example.com');
  gone('cc: first.last+tag@sub.example.co.uk', 'first.last');
});

test('Windows home directories lose the path prefix and the user name, whatever the spelling', () => {
  const cases: Array<[string, string, string]> = [
    ['C:\\Users\\alice\\work\\repo\\src\\a.ts failed', 'alice', '~\\work\\repo\\src\\a.ts failed'],
    ['C:/Users/Alice/work/x.ts', 'Alice', '~/work/x.ts'],
    ['c:\\users\\bob\\AppData\\Local\\arcfactory', 'bob', '~\\AppData\\Local\\arcfactory'],
    ['D:\\Documents and Settings\\carol\\x', 'carol', '~\\x'],
  ];
  for (const [input, user, expected] of cases) {
    const r = gone(input, user);
    assert.equal(r.text, expected);
  }
});

test('POSIX home directories lose the user name, and a path that merely contains "home" is left alone', () => {
  assert.equal(gone('cannot open /home/alice/src/x.ts', 'alice').text, 'cannot open ~/src/x.ts');
  assert.equal(gone('/Users/alice/Library/Logs', 'alice').text, '~/Library/Logs');
  assert.equal(gone('ls /root/.ssh', '/root').text, 'ls ~/.ssh');
  assert.equal(gone('wsl: /mnt/c/Users/alice/proj', 'alice').text, 'wsl: ~/proj');
  assert.equal(redactSnagText('see src/home/alice/notes.md and docs/Users/guide.md').redactions, 0);
  assert.equal(redactSnagText('see src/home/alice/notes.md').text, 'see src/home/alice/notes.md');
});

test('a home directory that is not under /home or C:\\Users is masked from the environment, with either slash and any drive-letter case', () => {
  assert.equal(gone('open /srv/alice-home/proj/x', 'alice-home', { homeDirs: ['/srv/alice-home'] }).text, 'open ~/proj/x');
  assert.equal(gone('open E:\\Dev\\zed\\proj', 'zed', { homeDirs: ['E:\\Dev\\zed'] }).text, 'open ~\\proj');
  assert.equal(gone('open e:/dev/zed/proj', 'zed', { homeDirs: ['E:\\Dev\\zed\\'] }).text, 'open ~/proj');
  // a bare root or a drive letter is never treated as a home directory
  assert.equal(redactSnagText('path /usr/bin', { homeDirs: ['/', 'C:'] }).text, 'path /usr/bin');
});

test('long opaque tokens are masked; git ids, hex digests, identifiers and ordinary prose are not', () => {
  gone('my key is Kq8ZxV3mN7pR2sT5uW9yB4cD6eF1gH0jLaXz', 'Kq8ZxV3mN7pR2sT5uW9yB4cD6eF1gH0jLaXz');
  const sha1 = 'a'.repeat(8) + '0123456789abcdef0123456789abcdef';
  const sha256 = 'f'.repeat(32) + '0123456789abcdef0123456789abcdef';
  for (const keep of [sha1, sha256, 'this_is_a_really_long_function_name_for_stuff_1', 'enroll --write refused a dirty work tree on windows']) {
    assert.equal(redactSnagText(`candidate ${keep} ok`).text, `candidate ${keep} ok`);
  }
});

test('output is one line: line breaks and tabs become a space and other control characters become visible escapes', () => {
  const r = redactSnagText('line one\r\nline two\tend\u0007\u202e');
  assert.equal(r.text, 'line one line two end\\x07\\u202e');
  assert.ok(!/[\r\n\t]/.test(r.text));
});

test('redaction is idempotent and does not touch a plain description of friction', () => {
  const messy = 'C:\\Users\\alice\\r token=abcdef123456 mail bob@x.org Kq8ZxV3mN7pR2sT5uW9yB4cD6eF1gH0jLaXz /home/alice/a';
  const once = redactSnagText(messy).text;
  assert.equal(redactSnagText(once).text, once);
  const plain = 'arcfactory enroll said "refusing: dirty work tree" but README says --allow-dirty is optional (exit 1, expected 0)';
  const r = redactSnagText(plain);
  assert.equal(r.text, plain);
  assert.equal(r.redactions, 0);
});

test('known limits are pinned so they are never mistaken for guarantees: what has no recognisable shape is not masked', () => {
  // Known limits, pinned so they are never mistaken for guarantees: a bare name, an IP address and a short hex secret have no shape to match.
  assert.equal(redactSnagText('ask alice at 10.1.2.3').text, 'ask alice at 10.1.2.3');
  assert.equal(redactSnagText('pin 4f9d2a').text, 'pin 4f9d2a');
});
