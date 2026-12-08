import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCommitId } from '../../src/domain/commit.ts';

test('isCommitId accepts exactly 40 or 64 lowercase hex characters', () => {
  assert.equal(isCommitId('a'.repeat(40)), true);
  assert.equal(isCommitId('0123456789abcdef'.repeat(4)), true);
});

test('isCommitId rejects any other length, uppercase, non-hex, non-strings and padded values', () => {
  for (const n of [0, 7, 39, 41, 63, 65, 128]) assert.equal(isCommitId('a'.repeat(n)), false, `${n} hex`);
  assert.equal(isCommitId('A'.repeat(40)), false);
  assert.equal(isCommitId('g'.repeat(40)), false);
  assert.equal(isCommitId(`${'a'.repeat(40)}\n`), false);
  assert.equal(isCommitId(` ${'a'.repeat(64)}`), false);
  for (const v of [undefined, null, 40, {}, ['a'.repeat(40)]]) assert.equal(isCommitId(v), false);
});
