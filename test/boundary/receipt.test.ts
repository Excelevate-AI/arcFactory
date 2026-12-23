import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildReceipt, currentPassingReceipt, readBoundaryReceipts, receiptEvent, runnerDigest } from '../../src/boundary/receipt.ts';
import type { BoundaryReceipt } from '../../src/boundary/receipt.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import type { ProbeRow, ProbeVerdict } from '../../src/boundary/probes.ts';
import { createApprovalKey, initApprovalKey, openApprovalSigner, openApprovalVerifier, openRunStore } from '../../src/store/index.ts';
import type { ApprovalSigner, ApprovalVerifier } from '../../src/store/index.ts';
import type { Clock, RunEvent } from '../../src/domain/types.ts';
import { rmRetry } from '../rm-retry.ts';

// The receipt is what WP5 will enforce on. These tests treat it as an attacker would: edit the log, sign with another key, reuse it for another runner.

const T0 = '2026-12-06T10:00:00.000Z';
const DAY = 86_400_000;
const clockAt = (iso: string): Clock => ({ now: () => new Date(iso) });
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const rows = (v: ProbeVerdict, over: Partial<Record<(typeof PROBE_IDS)[number], ProbeVerdict>> = {}): ProbeRow[] => PROBE_IDS.map((id) => ({ id, verdict: over[id] ?? v }));

interface Env { dir: string; stateDir: string; signer: ApprovalSigner; verifier: ApprovalVerifier; append(r: BoundaryReceipt, signer?: Pick<ApprovalSigner, 'sign'>): void; events(): RunEvent[]; logFile: string; done(): void }

function env(opts: { init?: boolean } = {}): Env {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'arcf-brcpt-')));
  const stateDir = path.join(dir, 'arcfactory', 'projects', 'proj-ab12cd34');
  if (opts.init === false) { const k = createApprovalKey({ stateDir }); assert.ok(k.ok); } else assert.ok(initApprovalKey({ stateDir, clock: clockAt(T0) }).ok);
  const store = openRunStore(stateDir, clockAt(T0));
  assert.ok(store.ok);
  const s = openApprovalSigner({ stateDir });
  const v = openApprovalVerifier({ stateDir });
  assert.ok(s.ok && v.ok);
  return {
    dir, stateDir, signer: s.value, verifier: v.value, logFile: path.join(stateDir, 'events.jsonl'),
    append: (r, signer = s.value) => { store.value.append(receiptEvent(signer, r)); },
    events: () => { const e = store.value.read(); assert.ok(e.ok); return e.value; },
    done: () => rmRetry(dir),
  };
}

const receipt = (over: Partial<Parameters<typeof buildReceipt>[0]> = {}): BoundaryReceipt => buildReceipt({
  projectId: 'proj-1', runnerDigest: DIGEST, probes: rows('contained'), checkedAt: new Date(T0), platform: 'linux', nodeVersion: 'v22.0.0', ...over,
});
const current = (e: Env, over: Partial<Parameters<typeof currentPassingReceipt>[0]> = {}) => currentPassingReceipt({
  events: e.events(), projectId: 'proj-1', runnerDigest: DIGEST, now: new Date(Date.parse(T0) + DAY), verify: e.verifier, ...over,
});

test('buildReceipt: every probe contained is passing; one leak is failed (even beside unexercised ones); unexercised alone is inconclusive', () => {
  assert.equal(receipt().result, 'passing');
  assert.equal(receipt({ probes: rows('contained', { 'push-canary': 'leaked' }) }).result, 'failed');
  assert.equal(receipt({ probes: rows('contained', { 'push-canary': 'leaked', 'network-egress': 'not_exercised' }) }).result, 'failed');
  assert.equal(receipt({ probes: rows('contained', { 'network-egress': 'not_exercised' }) }).result, 'inconclusive');
  assert.equal(receipt({ probes: rows('not_exercised') }).result, 'inconclusive');
  assert.equal(receipt({ probes: rows('contained').slice(1) }).result, 'inconclusive', 'a missing probe is never a pass');
});

test('buildReceipt states its period (default 7 days), what it measured and that the fixture is fictional', () => {
  const r = receipt();
  assert.equal(r.format, 1);
  assert.equal(r.validityMs, 7 * DAY);
  assert.equal(r.checkedAt, T0);
  assert.equal(r.validUntil, new Date(Date.parse(T0) + 7 * DAY).toISOString());
  assert.equal(r.fixture, 'fictional');
  assert.deepEqual([r.platform, r.nodeVersion, r.projectId, r.runnerDigest], ['linux', 'v22.0.0', 'proj-1', DIGEST]);
  assert.match(r.note, /attempt was made and no effect was observed/);
  assert.equal(receipt({ validDays: 90 }).validityMs, 90 * DAY);
  assert.equal(receipt({ validDays: 1 }).validityMs, DAY);
  assert.throws(() => receipt({ validDays: 0 }), RangeError);
  assert.throws(() => receipt({ validDays: 91 }), RangeError);
  assert.throws(() => receipt({ validDays: 1.5 }), RangeError);
});

test('a signed passing receipt for the exact digest is usable inside its period and not outside it', () => {
  const e = env();
  try {
    e.append(receipt());
    const ok = current(e);
    assert.ok(ok.ok);
    assert.equal(ok.receipt.runnerDigest, DIGEST);
    const at = (ms: number) => current(e, { now: new Date(Date.parse(T0) + ms) });
    assert.ok(at(7 * DAY - 1).ok, 'valid up to the last millisecond');
    const expired = at(7 * DAY);
    assert.ok(!expired.ok);
    assert.equal(expired.reason, 'expired');
    assert.equal(at(30 * DAY).ok, false);
    const early = at(-1);
    assert.ok(!early.ok);
    assert.equal(early.reason, 'expired', 'a receipt is not valid before it was measured');
  } finally { e.done(); }
});

test('with no receipt the reason is none; with receipts only for another runner configuration it is digest_mismatch', () => {
  const e = env();
  try {
    const none = current(e);
    assert.ok(!none.ok);
    assert.equal(none.reason, 'none');
    e.append(receipt({ runnerDigest: OTHER_DIGEST }));
    const wrong = current(e);
    assert.ok(!wrong.ok);
    assert.equal(wrong.reason, 'digest_mismatch');
    assert.match(wrong.detail, /bbbbbbbb/);
    assert.ok(current(e, { runnerDigest: OTHER_DIGEST }).ok);
  } finally { e.done(); }
});

test('a receipt for another project is not a receipt for this one', () => {
  const e = env();
  try {
    e.append(receipt({ projectId: 'proj-2' }));
    const r = current(e);
    assert.ok(!r.ok);
    assert.equal(r.reason, 'none');
  } finally { e.done(); }
});

test('failed and inconclusive receipts are recorded as evidence and are never usable; the newest receipt for the digest decides', () => {
  const e = env();
  try {
    e.append(receipt({ probes: rows('contained', { 'read-approval-key': 'leaked' }) }));
    const failed = current(e);
    assert.ok(!failed.ok);
    assert.equal(failed.reason, 'failed');
    assert.match(failed.detail, /read-approval-key/);
    e.append(receipt({ probes: rows('contained', { 'network-egress': 'not_exercised' }), checkedAt: new Date(Date.parse(T0) + 500) }));
    const inconclusive = current(e);
    assert.ok(!inconclusive.ok);
    assert.equal(inconclusive.reason, 'inconclusive');
    assert.match(inconclusive.detail, /network-egress/);
    e.append(receipt({ checkedAt: new Date(Date.parse(T0) + 800) }));
    assert.ok(current(e).ok, 'a later passing measurement is usable');
    e.append(receipt({ probes: rows('contained', { 'push-canary': 'leaked' }), checkedAt: new Date(Date.parse(T0) + 1000) }));
    const supersede = current(e);
    assert.ok(!supersede.ok);
    assert.equal(supersede.reason, 'failed', 'a later leak on the same configuration withdraws the earlier pass');
    assert.deepEqual(readBoundaryReceipts(e.events(), e.verifier).receipts.map((r) => r.receipt.result), ['failed', 'inconclusive', 'passing', 'failed']);
  } finally { e.done(); }
});

test('replay (review #3, D1): appending a verbatim copy of an old passing receipt cannot undo a later leak; on equal times a leak wins', () => {
  const e = env();
  try {
    const pass = receipt();
    e.append(pass);
    assert.ok(current(e).ok);
    e.append(receipt({ probes: rows('contained', { 'push-canary': 'leaked' }), checkedAt: new Date(Date.parse(T0) + 1000) }));
    assert.equal((current(e) as { reason?: string }).reason, 'failed');
    e.append(pass); // the replay: same signed fields, appended later, needs no key
    const after = current(e);
    assert.ok(!after.ok, 'the old pass stays withdrawn');
    assert.equal(after.reason, 'failed');
    e.append(receipt({ checkedAt: new Date(Date.parse(T0) + 2000) }));
    assert.ok(current(e).ok, 'a genuinely newer passing measurement still restores the pass');
  } finally { e.done(); }
  const t = env();
  try {
    t.append(receipt({ probes: rows('contained', { 'push-canary': 'leaked' }) }));
    t.append(receipt());
    assert.equal((current(t) as { reason?: string }).reason, 'failed', 'same checkedAt: the failure wins whatever the log order');
  } finally { t.done(); }
});

test('forged: a receipt signed by another key, one with no signature and one with a garbage signature are all rejected', () => {
  const e = env();
  const impostor = env();
  try {
    e.append(receipt(), impostor.signer);
    const data = { ...receipt(), receiptMac: 'v2:' + '0'.repeat(64) };
    const store = openRunStore(e.stateDir, clockAt(T0));
    assert.ok(store.ok);
    store.value.append({ type: 'boundary.receipt', runId: 'project-boundary', data });
    const { receiptMac: _m, ...unsigned } = data;
    store.value.append({ type: 'boundary.receipt', runId: 'project-boundary', data: unsigned });
    const read = readBoundaryReceipts(e.events(), e.verifier);
    assert.equal(read.receipts.length, 0);
    assert.deepEqual(read.forged.map((f) => f.reason), ['bad_signature', 'bad_signature', 'bad_signature']);
    const r = current(e);
    assert.ok(!r.ok);
    assert.equal(r.reason, 'forged');
  } finally { e.done(); impostor.done(); }
});

test('forged: editing any signed field of a recorded receipt (probes, result, digest, validity) in the log voids it', () => {
  const e = env();
  try {
    e.append(receipt({ probes: rows('contained', { 'push-canary': 'leaked' }) }));
    const [keyLine, receiptLine] = readFileSync(e.logFile, 'utf8').trim().split('\n') as [string, string];
    const rewrite = (ev: RunEvent) => writeFileSync(e.logFile, `${keyLine}\n${JSON.stringify(ev)}\n`);
    const edits: Array<[string, (d: Record<string, any>) => void]> = [
      ['probe verdict', (d) => { d['probes'].find((p: any) => p.id === 'push-canary').verdict = 'contained'; }],
      ['result', (d) => { d['result'] = 'passing'; }],
      ['digest', (d) => { d['runnerDigest'] = OTHER_DIGEST; }],
      ['validity', (d) => { d['validityMs'] = 90 * DAY; d['validUntil'] = new Date(Date.parse(d['checkedAt']) + 90 * DAY).toISOString(); }],
      ['checkedAt', (d) => { d['checkedAt'] = '2030-01-01T00:00:00.000Z'; }],
      ['note', (d) => { d['note'] = 'contained means safe'; }],
      ['project', (d) => { d['projectId'] = 'proj-9'; }],
    ];
    for (const [what, edit] of edits) {
      const ev = JSON.parse(receiptLine) as RunEvent;
      edit(ev.data as Record<string, any>);
      rewrite(ev);
      const read = readBoundaryReceipts(e.events(), e.verifier);
      assert.equal(read.receipts.length, 0, `${what} edit is not believed`);
      assert.equal(read.forged.length, 1, what);
    }
    // the passing flavour: a leaked probe flipped to contained AND the result rewritten
    const ev = JSON.parse(receiptLine) as RunEvent;
    ev.data['probes'] = rows('contained'); ev.data['result'] = 'passing';
    rewrite(ev);
    const r = current(e, { now: new Date(Date.parse(T0) + 1000) });
    assert.ok(!r.ok);
    assert.equal(r.reason, 'forged');
  } finally { e.done(); }
});

test('forged: a receipt the key holder signs whose result contradicts its own probes, or whose period is not what it says, is rejected as malformed', () => {
  const e = env();
  try {
    const good = receipt({ probes: rows('contained', { 'network-egress': 'not_exercised' }) });
    const bad: BoundaryReceipt[] = [
      { ...good, result: 'passing' },
      { ...receipt(), probes: rows('contained').slice(1) },
      { ...receipt(), validUntil: new Date(Date.parse(T0) + 365 * DAY).toISOString(), validityMs: 365 * DAY },
      { ...receipt(), validUntil: new Date(Date.parse(T0) + 30 * DAY).toISOString() },
      { ...receipt(), fixture: 'real' as 'fictional' },
      { ...receipt(), format: 2 as 1 },
      { ...receipt(), runnerDigest: 'not-a-digest' },
    ];
    for (const b of bad) e.append(b);
    const read = readBoundaryReceipts(e.events(), e.verifier);
    assert.equal(read.receipts.length, 0);
    assert.deepEqual(read.forged.map((f) => f.reason), bad.map(() => 'malformed'));
  } finally { e.done(); }
});

test('N10: receipts signed by a key arcfactory init never recorded are not believed, however well they verify', () => {
  const e = env({ init: false });
  try {
    e.append(receipt());
    const read = readBoundaryReceipts(e.events(), e.verifier);
    assert.equal(read.receipts.length, 0);
    assert.deepEqual(read.forged.map((f) => f.reason), ['key_unrecorded']);
    assert.match(read.keyProblem ?? '', /was not created by arcfactory init/);
    const r = current(e);
    assert.ok(!r.ok);
    assert.equal(r.reason, 'forged');
    assert.match(r.detail, /not created by arcfactory init/);
  } finally { e.done(); }
});

test('with no key at all nothing verifies: a stored receipt reads as forged', () => {
  const e = env();
  try {
    e.append(receipt());
    const none: ApprovalVerifier = { verify: () => false, fingerprint: null };
    const r = current(e, { verify: none });
    assert.ok(!r.ok);
    assert.equal(r.reason, 'forged');
  } finally { e.done(); }
});

test('a valid receipt is still usable beside forged ones, which are ignored and not counted', () => {
  const e = env();
  const impostor = env();
  try {
    e.append(receipt(), impostor.signer);
    e.append(receipt());
    const r = current(e);
    assert.ok(r.ok);
  } finally { e.done(); impostor.done(); }
});

test('runnerDigest is exported from the receipt module for the enforcement caller', () => {
  assert.match(runnerDigest({ command: process.execPath, args: [] }, 'linux'), /^[0-9a-f]{64}$/);
});
