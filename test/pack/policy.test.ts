import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePolicy } from '../../src/project/index.ts';

const base = { projectId: 'p', arcstackVersion: '1.0.0' };

test('contextBudgetBytes is optional; absent means the default budget applies and the key is not invented', () => {
  const r = validatePolicy(base);
  assert.ok(r.ok);
  assert.equal(Object.hasOwn(r.value, 'contextBudgetBytes'), false);
});

test('contextBudgetBytes accepts a whole number from 2048 to 262144 and nothing else', () => {
  for (const ok of [2048, 16384, 262144]) {
    const r = validatePolicy({ ...base, contextBudgetBytes: ok });
    assert.ok(r.ok, String(ok));
    assert.equal(r.value.contextBudgetBytes, ok);
  }
  for (const bad of [2047, 262145, 0, -5, 4096.5, '8192', null, true, NaN, [8192]]) {
    const r = validatePolicy({ ...base, contextBudgetBytes: bad });
    assert.ok(!r.ok, `${JSON.stringify(bad)} is refused`);
    assert.deepEqual(r.errors, ['contextBudgetBytes: must be a whole number of bytes from 2048 to 262144 (the default is 16384)']);
  }
});

test('unknown-key rules are intact beside the new key', () => {
  const r = validatePolicy({ ...base, contextBudgetBytes: 4096, contextBudget: 4096 });
  assert.ok(!r.ok);
  assert.deepEqual(r.errors, ['contextBudget: unknown key']);
});
