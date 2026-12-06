import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, digestOf, maxSize } from '../src/domain/digest.ts';
import { SIZE_ORDER } from '../src/domain/types.ts';

test('digest is independent of key order', () => {
  assert.equal(digestOf({ a: 1, b: { c: 2, d: 3 } }), digestOf({ b: { d: 3, c: 2 }, a: 1 }));
  assert.equal(canonicalJson({ b: 1, a: [2, { z: 1, y: 2 }] }), '{"a":[2,{"y":2,"z":1}],"b":1}');
});

test('maxSize raises but never lowers', () => {
  assert.equal(maxSize(SIZE_ORDER, 'feature', 'product'), 'product');
  assert.equal(maxSize(SIZE_ORDER, 'product', 'feature'), 'product');
});
