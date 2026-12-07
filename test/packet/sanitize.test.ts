import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeControl, sanitize } from '../../src/packet/index.ts';

test('escapeControl turns CR, LF, tab and other control characters into visible escapes and never emits a newline', () => {
  assert.equal(escapeControl('a\nb\r\nc\td'), 'a\\nb\\r\\nc\\td');
  assert.equal(escapeControl('x\u0000y\u001bz\u007f'), 'x\\x00y\\x1bz\\x7f');
  assert.equal(escapeControl('p\u2028q\u2029r\u0085s'), 'p\\u2028q\\u2029r\\x85s');
  assert.equal(escapeControl('safe \u202e txt'), 'safe \\u202e txt');
  assert.ok(!/[\r\n\u2028\u2029]/.test(escapeControl('\n\r\u2028')));
});

test('escapeControl leaves ordinary text, accents and emoji alone', () => {
  assert.equal(escapeControl('Zoë Müller 日本語 ✓ src/a b.ts'), 'Zoë Müller 日本語 ✓ src/a b.ts');
});

test('sanitize masks secrets (including multi-line PEM bodies) before escaping, so nothing leaks and nothing forges a line', () => {
  const t = sanitize('creds token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 -----BEGIN RSA PRIVATE KEY-----\nMIIEabcSECRETBODY\n-----END RSA PRIVATE KEY-----\nREADY');
  assert.ok(!t.includes('ghp_abcdef') && !t.includes('SECRETBODY'));
  assert.ok(!t.includes('\n'));
  assert.match(t, /\\nREADY$/);
});

test('N18: zero-width, word-joiner, bidi marks and tag characters become visible escapes; ordinary non-ASCII text is untouched', () => {
  const out = sanitize('rea​dy ⁠for\u{E0041}‏؜﻿ end');
  assert.doesNotMatch(out, /[​-‏⁠-⁤؜﻿\u{e0000}-\u{e007f}]/u);
  assert.equal(out, 'rea\\u200bdy \\u2060for\\u{e0041}\\u200f\\u061c\\ufeff end');
  assert.equal(sanitize('naïve café 日本語 ✓ émoji 👍'), 'naïve café 日本語 ✓ émoji 👍');
  assert.equal(sanitize('a‍️b'.replace('‍', '')), 'a️b', 'variation selectors are not format controls here');
});
