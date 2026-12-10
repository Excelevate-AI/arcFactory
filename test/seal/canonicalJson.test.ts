import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '../../src/seal/index.ts';

test('sorts object keys recursively and emits no whitespace', () => {
  assert.equal(canonicalize({ b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } }), '{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
});

test('is stable under key insertion order, at every depth', () => {
  assert.equal(canonicalize({ x: 1, y: { p: 1, q: 2 } }), canonicalize({ y: { q: 2, p: 1 }, x: 1 }));
  const a: Record<string, unknown> = {};
  const b: Record<string, unknown> = {};
  for (const k of ['k1', 'k2', 'k3', 'k4']) a[k] = k;
  for (const k of ['k4', 'k3', 'k2', 'k1']) b[k] = k;
  assert.equal(canonicalize(a), canonicalize(b));
});

test('sorts keys by UTF-16 code unit order', () => {
  assert.equal(canonicalize({ b: 1, B: 2, a: 3, é: 4 }), '{"B":2,"a":3,"b":1,"é":4}');
});

test('keeps array order and escapes strings by JSON rules', () => {
  assert.equal(canonicalize([3, 1, 2]), '[3,1,2]');
  assert.equal(canonicalize({ s: 'line\n"quote"\\' }), '{"s":"line\\n\\"quote\\"\\\\"}');
});

test('a value round-tripped through JSON.parse canonicalises to the same text', () => {
  const text = '{"b":[1,2,{"d":null,"c":"é"}],"a":1.5}';
  assert.equal(canonicalize(JSON.parse(text)), '{"a":1.5,"b":[1,2,{"c":"é","d":null}]}');
});

for (const [name, value] of [
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['undefined', undefined],
  ['function', () => 1],
  ['bigint', 1n],
  ['symbol', Symbol('s')],
  ['Date', new Date(0)],
  ['Map', new Map()],
  ['class instance', new (class Foo { x = 1; })()],
] as const) {
  test(`rejects non-JSON value ${name} (fail closed)`, () => {
    assert.throws(() => canonicalize({ v: value }), TypeError);
    assert.throws(() => canonicalize(value), TypeError);
  });
}

test('rejects undefined inside arrays and as an object value', () => {
  assert.throws(() => canonicalize([1, undefined]), TypeError);
  assert.throws(() => canonicalize({ a: undefined }), TypeError);
});

test('rejects sparse array holes instead of emitting invalid JSON', () => {
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => canonicalize([1, , 3]), TypeError);
  assert.throws(() => canonicalize({ checks: new Array(2) }), TypeError);
});

test('rejects cycles, direct and indirect, but allows a shared (non-cyclic) reference', () => {
  const o: Record<string, unknown> = {};
  o.self = o;
  assert.throws(() => canonicalize(o), /cyclic/);
  const a: Record<string, unknown> = {};
  const b: Record<string, unknown> = { a };
  a.b = b;
  assert.throws(() => canonicalize([a]), /cyclic/);
  const shared = { n: 1 };
  assert.equal(canonicalize({ x: shared, y: shared }), '{"x":{"n":1},"y":{"n":1}}');
});

test('accepts objects without a prototype and keeps an own "__proto__" key as data', () => {
  const bare = Object.create(null) as Record<string, unknown>;
  bare.z = 1;
  bare.a = 2;
  assert.equal(canonicalize(bare), '{"a":2,"z":1}');
  assert.equal(canonicalize(JSON.parse('{"__proto__":{"x":1},"a":1}')), '{"__proto__":{"x":1},"a":1}');
});
