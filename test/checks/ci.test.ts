import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCiResult } from '../../src/checks/index.ts';
import type { CheckReceipt } from '../../src/domain/types.ts';
import { HEAD, OTHER_HEAD } from './helpers.ts';

const NOW = new Date('2026-01-01T12:00:00.000Z');
const opts = { candidateHead: HEAD, provider: 'github', expectedWorkflow: 'ci.yml', now: NOW, maxAgeMs: 60 * 60 * 1000 };
const good = {
  provider: 'github', workflow: 'ci.yml', headSha: HEAD, status: 'completed', conclusion: 'success',
  startedAt: '2026-01-01T11:50:00.000Z', completedAt: '2026-01-01T11:55:00.000Z', url: 'https://ci.example/run/1',
};

function receipt(raw: unknown, o: Partial<typeof opts> = {}): CheckReceipt {
  const r = validateCiResult(raw, { ...opts, ...o });
  assert.ok(r.ok, 'a classified CI result always yields a receipt');
  return r.value;
}

test('completed success on the exact head from the expected provider/workflow passes', () => {
  const r = receipt(good);
  assert.equal(r.state, 'pass');
  assert.equal(r.candidateHead, HEAD);
  assert.equal(r.checkId, 'ci');
  assert.equal(r.cause, undefined);
  assert.equal(r.durationMs, 5 * 60 * 1000);
  assert.equal(r.startedAt, '2026-01-01T11:50:00.000Z');
});

test('failure, cancelled and timed_out conclusions fail', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const r = receipt({ ...good, conclusion });
    assert.equal(r.state, 'fail', conclusion);
    assert.match(r.outputExcerpt, new RegExp(conclusion));
  }
});

test('pending, queued and in_progress are blocked ci_pending, never pass', () => {
  for (const status of ['pending', 'queued', 'in_progress']) {
    const r = receipt({ ...good, status, conclusion: null, completedAt: null });
    assert.equal(r.state, 'blocked', status);
    assert.equal(r.cause, 'ci_pending', status);
  }
});

test('a "success" conclusion on a not-completed run is still pending', () => {
  const r = receipt({ ...good, status: 'in_progress' });
  assert.equal(r.cause, 'ci_pending');
  assert.equal(r.state, 'blocked');
});

test('unreachable CI (null, undefined, error object, unreachable flag) is blocked ci_unreachable', () => {
  for (const raw of [null, undefined, { error: 'ECONNREFUSED' }, { unreachable: true }, { status: 'unreachable' }]) {
    const r = receipt(raw);
    assert.equal(r.state, 'blocked');
    assert.equal(r.cause, 'ci_unreachable');
  }
});

test('a result for a different revision is blocked ci_wrong_revision even if green', () => {
  for (const headSha of [OTHER_HEAD, HEAD.slice(0, 7), HEAD.toUpperCase().replace(/A/g, 'F')]) {
    const r = receipt({ ...good, headSha });
    assert.equal(r.state, 'blocked');
    assert.equal(r.cause, 'ci_wrong_revision');
  }
});

test('wrong provider or workflow identity is blocked ci_identity_mismatch', () => {
  assert.equal(receipt({ ...good, provider: 'gitlab' }).cause, 'ci_identity_mismatch');
  assert.equal(receipt({ ...good, workflow: 'other.yml' }).cause, 'ci_identity_mismatch');
  assert.equal(receipt({ ...good, workflow: undefined }).cause, 'ci_identity_mismatch');
  // without an expected workflow, any workflow from the right provider is accepted
  assert.equal(receipt({ ...good, workflow: 'other.yml' }, { expectedWorkflow: undefined }).state, 'pass');
});

test('malformed results are blocked malformed_result', () => {
  for (const raw of ['green', 42, [], {}, { ...good, headSha: undefined }, { ...good, status: 7 }, { ...good, status: 'weird' },
    { ...good, completedAt: undefined }, { ...good, completedAt: 'not a date' }, { ...good, conclusion: 'neutral' }]) {
    const r = receipt(raw);
    assert.equal(r.state, 'blocked', JSON.stringify(raw));
    assert.equal(r.cause, 'malformed_result', JSON.stringify(raw));
  }
});

test('a passing result older than maxAgeMs is blocked as stale, a fresh one passes', () => {
  const old = { ...good, completedAt: '2026-01-01T09:00:00.000Z' };
  const r = receipt(old);
  assert.equal(r.state, 'blocked');
  assert.equal(r.cause, 'ci_stale');
  assert.match(r.outputExcerpt, /stale/);
  assert.equal(receipt(good, { maxAgeMs: 4 * 60 * 1000 }).state, 'blocked'); // 5 min old, limit 4
  assert.equal(receipt(good, { maxAgeMs: 6 * 60 * 1000 }).state, 'pass');
});

test('a completion time far in the future is not trusted', () => {
  const r = receipt({ ...good, completedAt: '2026-01-02T00:00:00.000Z' });
  assert.equal(r.state, 'blocked');
});

test('receipts are deterministic and carry a digest of the raw result', () => {
  const a = receipt(good);
  const b = receipt({ ...good });
  assert.equal(a.id, b.id);
  assert.equal(a.outputDigest, b.outputDigest);
  assert.notEqual(receipt({ ...good, conclusion: 'failure' }).outputDigest, a.outputDigest);
});

test('secrets in CI results do not leak into the excerpt', () => {
  const r = receipt({ ...good, conclusion: 'failure', summary: 'deploy failed token=abc123supersecret' });
  assert.ok(!r.outputExcerpt.includes('abc123supersecret'));
});
