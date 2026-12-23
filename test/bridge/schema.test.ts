import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateInvocation } from '../../src/bridge/index.ts';
import { invocation } from './fixtures.ts';

test('a complete invocation is accepted', () => {
  const r = validateInvocation(invocation());
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.invocationId, 'inv-1');
    assert.equal(r.value.role, 'maker');
    assert.deepEqual(r.value.policy, { allowRepoLog: false, allowPush: false, allowPr: false });
  }
});

function errorsOf(x: unknown): string[] {
  const r = validateInvocation(x);
  assert.equal(r.ok, false);
  return r.ok ? [] : r.errors;
}

test('policy defaults to all-false when absent or partial', () => {
  const noPolicy = invocation();
  delete noPolicy['policy'];
  const a = validateInvocation(noPolicy);
  assert.deepEqual(a.ok && a.value.policy, { allowRepoLog: false, allowPush: false, allowPr: false });
  const b = validateInvocation(invocation({ policy: { allowPr: true } }));
  assert.deepEqual(b.ok && b.value.policy, { allowRepoLog: false, allowPush: false, allowPr: true });
});

test('non-objects are rejected', () => {
  for (const bad of [null, 'prose answer', 42, [], undefined]) {
    assert.equal(validateInvocation(bad).ok, false);
  }
});

test('unknown schemaVersion is rejected', () => {
  assert.match(errorsOf(invocation({ schemaVersion: 2 })).join('\n'), /schemaVersion/);
});

test('all errors are reported together: missing, wrong type, bad enum, extra field', () => {
  const bad = invocation({ role: 'wizard', allowedTools: 'Read', size: 7, surprise: true });
  delete bad['inputRevision'];
  const errs = errorsOf(bad);
  assert.equal(errs.length, 5);
  assert.ok(errs.some((e) => e.includes('inputRevision')));
  assert.ok(errs.some((e) => e.includes('role')));
  assert.ok(errs.some((e) => e.includes('allowedTools')));
  assert.ok(errs.some((e) => e.includes('size')));
  assert.ok(errs.some((e) => e.includes('surprise')));
});

test('nested briefRef and policy shapes are checked, including extra keys', () => {
  const errs = errorsOf(invocation({ briefRef: { path: 'p' , extra: 1 }, policy: { allowPush: 'yes', allowTunnel: true } }));
  assert.ok(errs.some((e) => e.includes('briefRef.digest')));
  assert.ok(errs.some((e) => e.includes('briefRef.extra')));
  assert.ok(errs.some((e) => e.includes('policy.allowPush')));
  assert.ok(errs.some((e) => e.includes('policy.allowTunnel')));
});

// Git repositories use SHA-1 (40 hex) or SHA-256 (64 hex) object ids. The bridge accepts both and nothing else.
import { validateBridgeResult } from '../../src/bridge/index.ts';
import { resultFor } from './fixtures.ts';
import type { Invocation } from '../../src/bridge/index.ts';

test('SHA-256: a 64-hex inputRevision is echoed and a 64-hex candidateHead is accepted; 40-hex still is', () => {
  const rev = 'c'.repeat(64);
  const inv = validateInvocation(invocation({ inputRevision: rev }));
  assert.ok(inv.ok);
  assert.equal(inv.value.inputRevision, rev);
  for (const head of ['d'.repeat(64), 'd'.repeat(40)]) {
    const r = validateBridgeResult(resultFor(inv.value as Invocation, { candidateHead: head }));
    assert.equal(r.ok, true, r.ok ? '' : r.errors.join(';'));
  }
});

test('a candidateHead of 41, 63 or 65 hex characters is refused', () => {
  const inv = validateInvocation(invocation());
  assert.ok(inv.ok);
  for (const n of [41, 63, 65]) {
    const r = validateBridgeResult(resultFor(inv.value as Invocation, { candidateHead: 'd'.repeat(n) }));
    assert.equal(r.ok, false, `${n} hex`);
    assert.match(r.ok ? '' : r.errors.join(';'), /candidateHead: must be a full git commit id/);
  }
});

test('a result may carry usage: non-negative numbers and a known source, nothing else', async () => {
  const { validateBridgeResult } = await import('../../src/bridge/index.ts');
  const base = { schemaVersion: 1, invocationId: 'i', arcstackVersion: '1', role: 'checker', stage: 'review', inputRevision: 'x'.repeat(40), status: 'ok', artifacts: [], contextId: 'c', findings: [] };
  const good = { requests: 1, inputTokens: 2, outputTokens: 3, estimatedUsd: 0.01, source: 'proxy' };
  assert.equal(validateBridgeResult({ ...base, usage: good }).ok, true);
  for (const bad of [{ ...good, estimatedUsd: -1 }, { ...good, source: 'me' }, { ...good, requests: 'x' }, { ...good, extra: 1 }, { ...good, incomplete: 'yes' }]) {
    assert.equal(validateBridgeResult({ ...base, usage: bad }).ok, false, JSON.stringify(bad));
  }
});
