// N10 (WP3): the approval key is created only by an explicit owner action, recorded in the run log with its fingerprint, and never adopted unrecorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalKeyFile, createApprovalKey, initApprovalKey, inspectApprovalKey, openApprovalSigner, openApprovalVerifier, openRunStore } from '../../src/store/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { rmRetry } from '../rm-retry.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function root() {
  const dir = mkdtempSync(path.join(tmpdir(), 'af-keyinit-'));
  const stateDir = path.join(dir, 'arcfactory', 'projects', 'proj-ab12cd34');
  return { dir, stateDir, keyFile: approvalKeyFile({ stateDir }), done: () => rmRetry(dir) };
}
const fixedBytes = (b: number) => (n: number) => new Uint8Array(n).fill(b);
const clockAt = (iso: string): Clock => ({ now: () => new Date(iso) });
const T0 = '2026-12-06T10:00:00.000Z';
/** Independent of the code under test: the documented fingerprint is the first 16 hex characters of SHA-256 over the raw key bytes. */
const fingerprintOfByte = (b: number): string => createHash('sha256').update(Buffer.alloc(32, b)).digest('hex').slice(0, 16);
const logOf = (stateDir: string) => {
  const s = openRunStore(stateDir, clockAt(T0));
  assert.ok(s.ok);
  const r = s.value.read();
  assert.ok(r.ok);
  return r.value;
};
const approval = { id: 'a1', approver: 'richard', action: 'export_packet', target: '/x', scope: 'slice:S1', runId: 'r1', grantedAt: 't0', expiresAt: 't1' };

test('init creates the key and a key.created record holding its fingerprint, the time and who made it, and never the key', () => {
  const r = root();
  try {
    const out = initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7) });
    assert.ok(out.ok);
    assert.equal(out.value.kind, 'created');
    assert.equal(readFileSync(r.keyFile, 'utf8').trim(), '07'.repeat(32));
    if (process.platform !== 'win32') assert.equal(statSync(r.keyFile).mode & 0o777, 0o600, 'POSIX modes are not asserted on Windows');
    const events = logOf(r.stateDir);
    assert.deepEqual(events.map((e) => e.type), ['key.created']);
    assert.deepEqual(events[0]!.data, { fingerprint: fingerprintOfByte(7), createdBy: 'arcfactory', createdAt: T0 });
    assert.equal(events[0]!.ts, T0);
    assert.doesNotMatch(readFileSync(path.join(r.stateDir, 'events.jsonl'), 'utf8'), /0707070707/, 'the key bytes never reach the run log');
    const seen = inspectApprovalKey({ stateDir: r.stateDir });
    assert.ok(seen.ok);
    assert.deepEqual(seen.value, { state: 'recorded', fingerprint: fingerprintOfByte(7), createdAt: T0 });
  } finally { r.done(); }
});

test('a second init changes nothing and appends no second record', () => {
  const r = root();
  try {
    assert.ok(initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7) }).ok);
    const again = initApprovalKey({ stateDir: r.stateDir, clock: clockAt('2027-01-01T00:00:00.000Z'), randomBytes: fixedBytes(9) });
    assert.ok(again.ok);
    assert.equal(again.value.kind, 'unchanged');
    assert.equal(readFileSync(r.keyFile, 'utf8').trim(), '07'.repeat(32));
    assert.equal(logOf(r.stateDir).length, 1);
  } finally { r.done(); }
});

test('signing without a key fails, names arcfactory init, and creates nothing (no lazy creation)', () => {
  const r = root();
  try {
    const s = openApprovalSigner({ stateDir: r.stateDir });
    assert.equal(s.ok, false);
    if (!s.ok) assert.match(s.errors.join(' '), /arcfactory init/);
    assert.equal(existsSync(r.keyFile), false);
    assert.equal(existsSync(path.dirname(r.keyFile)), false, 'not even the keys directory is created by a signing path');
    assert.equal(existsSync(r.stateDir), false);
  } finally { r.done(); }
});

test('a key that already exists without a creation record is refused, left untouched, and nothing is recorded', () => {
  const r = root();
  try {
    assert.ok(createApprovalKey({ stateDir: r.stateDir, randomBytes: fixedBytes(0xab) }).ok, 'another process made it first');
    const out = initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7) });
    assert.ok(out.ok);
    assert.equal(out.value.kind, 'refused');
    if (out.value.kind === 'refused') {
      assert.equal(out.value.fingerprint, fingerprintOfByte(0xab));
      assert.match(out.value.reason, /not created by arcfactory init, or was replaced/);
    }
    assert.equal(readFileSync(r.keyFile, 'utf8').trim(), 'ab'.repeat(32), 'the key is not adopted, replaced or deleted');
    assert.equal(logOf(r.stateDir).length, 0);
    const seen = inspectApprovalKey({ stateDir: r.stateDir });
    assert.ok(seen.ok);
    assert.equal(seen.value.state, 'unrecorded');
  } finally { r.done(); }
});

test('a key whose fingerprint differs from the recorded one is refused as replaced', () => {
  const r = root();
  try {
    assert.ok(initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7) }).ok);
    writeFileSync(r.keyFile, `${'cd'.repeat(32)}\n`);
    const seen = inspectApprovalKey({ stateDir: r.stateDir });
    assert.ok(seen.ok);
    assert.equal(seen.value.state, 'replaced');
    const out = initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(9) });
    assert.ok(out.ok);
    assert.equal(out.value.kind, 'refused');
  } finally { r.done(); }
});

test('--rotate-key moves the old key aside (never deleted), creates and records a fresh key; old approvals no longer verify, new ones do', () => {
  const r = root();
  try {
    assert.ok(createApprovalKey({ stateDir: r.stateDir, randomBytes: fixedBytes(0xab) }).ok);
    const oldSigner = openApprovalSigner({ stateDir: r.stateDir });
    assert.ok(oldSigner.ok);
    const oldMac = oldSigner.value.sign(approval);

    const out = initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(5), rotate: true });
    assert.ok(out.ok);
    assert.equal(out.value.kind, 'rotated');
    if (out.value.kind !== 'rotated') return;
    assert.equal(out.value.previousFingerprint, fingerprintOfByte(0xab));
    assert.equal(out.value.fingerprint, fingerprintOfByte(5));
    assert.ok(existsSync(out.value.movedTo), 'the old key still exists');
    assert.equal(readFileSync(out.value.movedTo, 'utf8').trim(), 'ab'.repeat(32), 'byte for byte');
    assert.notEqual(out.value.movedTo, r.keyFile);
    assert.equal(path.dirname(out.value.movedTo), path.dirname(r.keyFile), 'beside the key, in the keys directory');
    assert.equal(readFileSync(r.keyFile, 'utf8').trim(), '05'.repeat(32));
    assert.deepEqual(logOf(r.stateDir).map((e) => [e.type, e.data['fingerprint']]), [['key.created', fingerprintOfByte(5)]]);

    const v = openApprovalVerifier({ stateDir: r.stateDir });
    assert.ok(v.ok);
    assert.equal(v.value.verify(approval, oldMac), false, 'an approval signed by the old key is unverifiable');
    const fresh = openApprovalSigner({ stateDir: r.stateDir });
    assert.ok(fresh.ok);
    assert.equal(v.value.verify(approval, fresh.value.sign(approval)), true);
    const seen = inspectApprovalKey({ stateDir: r.stateDir });
    assert.ok(seen.ok);
    assert.equal(seen.value.state, 'recorded');
    // A second rotation does not overwrite the first aside copy.
    const second = initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(6), rotate: true });
    assert.ok(second.ok && second.value.kind === 'rotated');
    assert.equal(readdirSync(path.dirname(r.keyFile)).length, 3, 'live key plus two kept-aside keys');
  } finally { r.done(); }
});

test('--rotate-key with no key yet simply creates one; with a malformed key it moves it aside', () => {
  const r = root();
  try {
    const a = initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7), rotate: true });
    assert.ok(a.ok);
    assert.equal(a.value.kind, 'created');
    const b = root();
    try {
      mkdirSync(path.dirname(b.keyFile), { recursive: true });
      writeFileSync(b.keyFile, 'not a key');
      const plain = initApprovalKey({ stateDir: b.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7) });
      assert.equal(plain.ok && plain.value.kind === 'refused', true, 'a malformed key is not replaced without --rotate-key');
      assert.equal(readFileSync(b.keyFile, 'utf8'), 'not a key');
      const rot = initApprovalKey({ stateDir: b.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7), rotate: true });
      assert.ok(rot.ok && rot.value.kind === 'rotated');
      if (rot.ok && rot.value.kind === 'rotated') {
        assert.equal(rot.value.previousFingerprint, null);
        assert.equal(readFileSync(rot.value.movedTo, 'utf8'), 'not a key');
      }
    } finally { b.done(); }
  } finally { r.done(); }
});

test('the verifier carries the key fingerprint; with no key it is null', () => {
  const r = root();
  try {
    const none = openApprovalVerifier({ stateDir: r.stateDir });
    assert.ok(none.ok);
    assert.equal(none.value.fingerprint, null);
    assert.ok(initApprovalKey({ stateDir: r.stateDir, clock: clockAt(T0), randomBytes: fixedBytes(7) }).ok);
    const v = openApprovalVerifier({ stateDir: r.stateDir });
    assert.ok(v.ok);
    assert.equal(v.value.fingerprint, fingerprintOfByte(7));
    const s = openApprovalSigner({ stateDir: r.stateDir });
    assert.ok(s.ok);
    assert.equal(s.value.fingerprint, fingerprintOfByte(7));
  } finally { r.done(); }
});

test('eight processes racing `init` end with one key and exactly one creation record', async () => {
  const r = root();
  try {
    const outs = await Promise.all(Array.from({ length: 8 }, () => new Promise<string>((resolve, reject) => {
      const c = spawn(process.execPath, [path.join(HERE, '..', 'adversarial', 'key-race-child.ts')], { env: { ...process.env, ARCF_CHILD: JSON.stringify({ stateDir: r.stateDir }) } });
      let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('error', reject); c.on('close', () => resolve(o));
    })));
    const kinds = outs.map((o) => o.split(' ')[0]);
    assert.equal(kinds.filter((k) => k === 'created').length, 1, outs.join(' | '));
    assert.ok(kinds.every((k) => k === 'created' || k === 'unchanged' || k === 'refused'), outs.join(' | '));
    assert.equal(readdirSync(path.dirname(r.keyFile)).length, 1);
    assert.equal(logOf(r.stateDir).filter((e) => e.type === 'key.created').length, 1);
  } finally { r.done(); }
});

test('a key file another process is still writing is waited for, not refused as malformed (the `init` race)', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'arcf-keywait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'projects', 'p-wait');
  const keys = join(root, 'keys');
  mkdirSync(state, { recursive: true });
  mkdirSync(keys, { recursive: true });
  const file = approvalKeyFile({ stateDir: state, keysDir: keys });
  writeFileSync(file, ''); // the creator has made the file but not yet written its contents
  const finish = spawn(process.execPath, ['-e', `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(file)}, '${'ab'.repeat(32)}\\n'), 80)`], { stdio: 'ignore' });
  const done = new Promise<void>((resolve) => finish.on('close', () => resolve()));
  const r = initApprovalKey({ stateDir: state, keysDir: keys, clock: { now: () => new Date('2026-12-06T10:00:00.000Z') } });
  await done;
  assert.ok(r.ok, r.ok ? '' : r.errors.join('; '));
  // The completed key is real but nobody recorded it: refused WITH its fingerprint (never "unreadable", never adopted).
  assert.equal(r.value.kind, 'refused');
  assert.match(String((r.value as { fingerprint: string | null }).fingerprint), /^[0-9a-f]{16}$/);
});

test('a racer that loses the exclusive create waits for the winner to finish writing instead of reporting a failure (the `init` race, losing side)', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'arcf-keylose-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'projects', 'p-lose');
  const keys = join(root, 'keys');
  mkdirSync(state, { recursive: true });
  mkdirSync(keys, { recursive: true });
  const file = approvalKeyFile({ stateDir: state, keysDir: keys });
  let finisher: Promise<void> | undefined;
  // The key is absent at our first read. Another process then wins the create, between our read and our write: the winner has made
  // the file but not yet written it. The source of random bytes is the moment in between, so it plays the winner.
  const randomBytes = (n: number): Uint8Array => {
    writeFileSync(file, '');
    const finish = spawn(process.execPath, ['-e', `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(file)}, '${'cd'.repeat(32)}\\n'), 150)`], { stdio: 'ignore' });
    finisher = new Promise<void>((resolve) => finish.on('close', () => resolve()));
    return new Uint8Array(n).fill(7);
  };
  const r = initApprovalKey({ stateDir: state, keysDir: keys, randomBytes, clock: { now: () => new Date('2026-12-06T10:00:00.000Z') } });
  await finisher;
  assert.ok(r.ok, r.ok ? '' : r.errors.join('; '));
  assert.equal(r.value.kind, 'refused', 'the winner\'s key is not ours: refused, never adopted, and never a failure');
  assert.match(String((r.value as { reason?: string }).reason), /another process created the key/);
});
