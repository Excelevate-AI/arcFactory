import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPacket, verifySources } from '../../src/packet/index.ts';
import type { SourceRef } from '../../src/packet/index.ts';
import { HEAD, readyInput, receipt, T0, T1 } from './fixtures.ts';

// sha256("hello receipt\n") computed independently with `sha256sum`.
const HELLO_SHA = '7bd9f35cce9ab2cf0f7f1b0d3c4c4edbd1df87c86a1ee90ea14fd48bd0c0c2c9';

function repo() {
  const root = mkdtempSync(path.join(tmpdir(), 'af-sources-'));
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('verifySources buckets existing, missing, changed and aged sources', () => {
  const { root, done } = repo();
  try {
    mkdirSync(path.join(root, 'receipts'));
    writeFileSync(path.join(root, 'receipts', 'good.json'), 'hello receipt\n');
    writeFileSync(path.join(root, 'receipts', 'edited.json'), 'changed after the digest was taken\n');
    const good: SourceRef = { kind: 'receipt', ref: 'receipts/good.json', digest: HELLO_SHA, checkedAt: T0 };
    const missing: SourceRef = { kind: 'receipt', ref: 'receipts/gone.json', checkedAt: T0 };
    const edited: SourceRef = { kind: 'receipt', ref: 'receipts/edited.json', digest: HELLO_SHA, checkedAt: T0 };
    const idOnly: SourceRef = { kind: 'git', ref: HEAD, checkedAt: T0 };
    const old: SourceRef = { kind: 'event', ref: 'evt-9', checkedAt: '2026-12-01T00:00:00.000Z' };
    const r = verifySources([good, missing, edited, idOnly, old], {
      repoRoot: root, now: T1, maxAgeMs: 24 * 3600 * 1000,
    });
    assert.deepEqual(r.ok, [good, idOnly]);
    assert.deepEqual(r.unavailable, [missing]);
    assert.deepEqual(r.stale, [edited, old]);
  } finally { done(); }
});

test('verifySources treats path escapes and unreadable files as unavailable, via the injectable reader', () => {
  const { root, done } = repo();
  try {
    const escape: SourceRef = { kind: 'map', ref: '../outside.json', checkedAt: T0 };
    const absolute: SourceRef = { kind: 'map', ref: path.resolve(root, '..', 'abs.json'), checkedAt: T0 };
    const denied: SourceRef = { kind: 'map', ref: 'docs/map.json', checkedAt: T0 };
    const r = verifySources([escape, absolute, denied], {
      repoRoot: root, now: T1,
      readFile: () => { throw new Error('EACCES'); },
    });
    assert.deepEqual(r.unavailable, [escape, absolute, denied]);
    assert.deepEqual(r.ok.concat(r.stale), []);
  } finally { done(); }
});

test('deleting a linked receipt file leaves no green claim for it in the regenerated packet', () => {
  const { root, done } = repo();
  try {
    mkdirSync(path.join(root, 'receipts'));
    for (const n of ['r-unit', 'r-lint']) writeFileSync(path.join(root, 'receipts', `${n}.json`), `{"id":"${n}"}`);
    const sources: SourceRef[] = [
      { kind: 'receipt', ref: 'receipts/r-unit.json', checkedAt: T0 },
      { kind: 'receipt', ref: 'receipts/r-lint.json', checkedAt: T0 },
    ];
    const input = readyInput({ sources, receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint')] });

    const before = buildPacket({ ...input, sourceCheck: verifySources(sources, { repoRoot: root, now: T1 }) });
    assert.equal(before.markdown.split('\n')[0], 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)');

    unlinkSync(path.join(root, 'receipts', 'r-unit.json'));
    const after = buildPacket({ ...input, sourceCheck: verifySources(sources, { repoRoot: root, now: T1 }) });
    assert.equal(after.markdown.split('\n')[0], 'NOT READY');
    assert.ok(after.json.reasons.includes('source receipt:receipts/r-unit.json is UNAVAILABLE'));
    assert.equal(after.json.receipts.find((r) => r.id === 'r-unit')?.state, 'UNAVAILABLE');
    assert.deepEqual(after.json.acceptance.filter((a) => a.checkId === 'unit').map((a) => a.state), ['UNAVAILABLE', 'UNAVAILABLE']);
    assert.match(after.markdown, /^\| r-unit \| unit \| UNAVAILABLE \|/m);
    assert.doesNotMatch(after.markdown, /^\| r-unit \| unit \| pass \|/m);
    assert.equal(after.json.receipts.find((r) => r.id === 'r-lint')?.state, 'pass');
  } finally { done(); }
});

test('a stale source marks its claim STALE and downgrades a ready status', () => {
  const stale: SourceRef = { kind: 'map', ref: 'docs/arcfactory/map.json', checkedAt: T0 };
  const p = buildPacket(readyInput({ sourceCheck: { ok: [], unavailable: [], stale: [stale] } }));
  assert.equal(p.json.status, 'not_ready');
  assert.equal(p.json.claims.plan, 'STALE');
  assert.match(p.markdown, /^\| Plan revision \| 3 \| map:docs\/arcfactory\/map.json \| STALE \|$/m);
});

test('sources shown without a verification result are labelled unverified, not ok', () => {
  const p = buildPacket(readyInput());
  assert.ok(p.json.sources.every((s) => s.state === 'unverified'));
});
