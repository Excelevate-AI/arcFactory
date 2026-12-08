import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleReceipts, latestFreshState } from '../../src/checks/index.ts';
import type { CheckReceipt } from '../../src/domain/types.ts';
import { HEAD, OTHER_HEAD, nodeCheck } from './helpers.ts';

function rec(checkId: string, head: string, state: CheckReceipt['state'], startedAt: string): CheckReceipt {
  return {
    id: `${checkId}-${head.slice(0, 2)}-${startedAt}`, checkId, definitionDigest: 'd', candidateHead: head, state,
    exitCode: state === 'pass' ? 0 : 1, durationMs: 1, environment: { platform: 'x', node: 'y', cwd: 'z' },
    startedAt, outputDigest: '', outputExcerpt: '',
  };
}

test('staleReceipts splits receipts by whether they were observed on the current head', () => {
  const a = rec('unit', HEAD, 'pass', '2026-01-01T00:00:00Z');
  const b = rec('unit', OTHER_HEAD, 'pass', '2026-01-01T00:00:01Z');
  const { fresh, stale } = staleReceipts([a, b], HEAD);
  assert.deepEqual(fresh, [a]);
  assert.deepEqual(stale, [b]);
});

test('a changed head removes the previous pass: state is stale, not pass', () => {
  const defs = [nodeCheck('unit', '')];
  const before = latestFreshState([rec('unit', HEAD, 'pass', '2026-01-01T00:00:00Z')], defs, HEAD);
  assert.deepEqual(before, { unit: 'pass' });
  const after = latestFreshState([rec('unit', HEAD, 'pass', '2026-01-01T00:00:00Z')], defs, OTHER_HEAD);
  assert.deepEqual(after, { unit: 'stale' });
});

test('never-run checks are planned; stale and fresh are told apart per check', () => {
  const defs = [nodeCheck('unit', ''), nodeCheck('lint', ''), nodeCheck('build', '')];
  const rs = [rec('unit', OTHER_HEAD, 'pass', '2026-01-01T00:00:00Z'), rec('lint', HEAD, 'fail', '2026-01-01T00:00:00Z')];
  assert.deepEqual(latestFreshState(rs, defs, HEAD), { unit: 'stale', lint: 'fail', build: 'planned' });
});

test('the latest receipt for the head wins; a later fail overrides an earlier pass and vice versa', () => {
  const defs = [nodeCheck('unit', '')];
  const t = (n: number) => `2026-01-01T00:00:0${n}Z`;
  assert.deepEqual(latestFreshState([rec('unit', HEAD, 'pass', t(1)), rec('unit', HEAD, 'fail', t(2))], defs, HEAD), { unit: 'fail' });
  assert.deepEqual(latestFreshState([rec('unit', HEAD, 'fail', t(2)), rec('unit', HEAD, 'pass', t(1))], defs, HEAD), { unit: 'fail' }, 'order of the array does not matter');
  assert.deepEqual(latestFreshState([rec('unit', HEAD, 'fail', t(1)), rec('unit', HEAD, 'pass', t(2))], defs, HEAD), { unit: 'pass' });
});

test('an old-head pass never masks a fresh blocked receipt', () => {
  const defs = [nodeCheck('unit', '')];
  const rs = [rec('unit', OTHER_HEAD, 'pass', '2026-01-01T00:00:09Z'), rec('unit', HEAD, 'blocked', '2026-01-01T00:00:01Z')];
  assert.deepEqual(latestFreshState(rs, defs, HEAD), { unit: 'blocked' });
});

test('receipts for checks that are not defined are ignored', () => {
  assert.deepEqual(latestFreshState([rec('ghost', HEAD, 'pass', '2026-01-01T00:00:00Z')], [nodeCheck('unit', '')], HEAD), { unit: 'planned' });
});
