import { createHash, createHmac, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../domain/digest.ts';
import { approvalKeyTrust } from '../domain/keyTrust.ts';
import type { KeyTrust } from '../domain/keyTrust.ts';
import { parseMac } from '../domain/signingScheme.ts';
import type { MacInfo } from '../domain/signingScheme.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { Clock } from '../domain/types.ts';
import { openEd25519Keys } from './signing.ts';
import type { Ed25519Keys } from './signing.ts';
import { openRunLogReadOnly, openRunStore } from './store.ts';

/**
 * Tamper-evident approvals.
 *
 * `arcfactory approve`, `plan approve` and `packet export --as` sign what they record with HMAC-SHA256 over the canonical JSON
 * of the whole recorded payload (the event data, including the waiting id it settles; MAC format `v2:<hex>`), using a random per-project key kept OUTSIDE the state directory and the maker workspaces
 * (`<arcfactory data root>/keys/<state dir name>.key`, mode 0600 where the platform supports it). Every consumer that reads an
 * approval back out of the run log verifies the MAC and treats an unsigned or invalid one as absent.
 *
 * The key is created only by the owner's explicit `arcfactory init` (`initApprovalKey`), never by a signing path (N10): creation
 * writes a `key.created` record with the key's FINGERPRINT to the private run log, and the ledger honours approvals only while the
 * key on disk has a recorded fingerprint. A key nobody recorded, or one replaced after init, is refused adoption and reported;
 * `--rotate-key` moves it aside (renamed, never deleted) and starts a recorded one.
 *
 * Additive Ed25519 (docs/SIGNING.md): a verifier opened here ALSO verifies records signed with the project's Ed25519 key (MAC format
 * `ed25519:v1:<key id>:<signature>`), dispatching on the format of the MAC; it needs only the public key for that. HMAC records verify exactly
 * as before and for as long as the HMAC key exists. Which scheme NEW records use is a separate, owner-chosen setting (src/domain/signingScheme.ts,
 * `arcfactory keys select`); this file's signer is always HMAC.
 *
 * What this is, honestly: it stops a maker (or any process) that can only WRITE to the run log from inventing an approval,
 * because it cannot compute the MAC without the key. It is NOT authentication of a person, and it does NOT stop other code
 * running as the same OS user that can read the key file; nothing in this repository can. Real containment of a maker
 * needs the runtime sandbox (docs/DESIGN.md, ADR-001). Likewise the creation record makes a key made by an earlier process
 * DETECTABLE; a same-user maker that can write both the key and the record is not stopped (docs/GATE4-PLAN.md WP4 to WP6).
 */

/** Versioned: format 2 covers the whole event payload (N11). The old bare-hex format (domain `/1`, approval object only) is never accepted. */
const DOMAIN = 'arcfactory.approval.mac/2\n';
const MAC_FORMAT = /^v2:[0-9a-f]{64}$/;
const KEY_PATTERN = /^[0-9a-f]{64}$/;

export interface ApprovalKeyOptions {
  /** The project's private state directory. The key lives beside, not inside, `projects/`: `<root>/keys/<basename>.key`. */
  stateDir: string;
  /** Overrides the directory that holds key files (tests). */
  keysDir?: string;
  /** Injected for tests; defaults to `node:crypto.randomBytes`. */
  randomBytes?: (size: number) => Uint8Array;
}

export interface ApprovalVerifier {
  /**
   * True only when `mac` is the valid MAC (HMAC) or signature (Ed25519, by the key id the MAC names) of exactly this value. Missing key,
   * missing or malformed mac, a scheme this verifier has no key for, an unknown Ed25519 key id: false.
   */
  verify(value: unknown, mac: unknown): boolean;
  /** Which scheme a MAC claims, and for Ed25519 whether its key id is trusted here. Lets the ledger judge each record by its own scheme. */
  macInfo?(mac: unknown): MacInfo;
  /** Fingerprint of the key this verifies with (16 hex characters of SHA-256 over the key bytes), or null when there is no key. Never the key. */
  readonly fingerprint: string | null;
}
export interface ApprovalSigner extends ApprovalVerifier {
  sign(value: unknown): string;
  readonly fingerprint: string;
}

/** The documented fingerprint: the first 16 hex characters of SHA-256 over the raw key bytes. It identifies a key; it does not let anyone sign. */
export function keyFingerprint(key: Uint8Array): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function approvalKeyFile(opts: Pick<ApprovalKeyOptions, 'stateDir' | 'keysDir'>): string {
  const state = path.resolve(opts.stateDir);
  const dir = opts.keysDir ?? path.join(path.dirname(path.dirname(state)), 'keys');
  return path.join(dir, `${path.basename(state)}.key`);
}

function macOf(key: Buffer, value: unknown): string {
  return `v2:${createHmac('sha256', key).update(DOMAIN).update(canonicalJson(value)).digest('hex')}`;
}

function verifierFor(key: Buffer | null, ed: Ed25519Keys): ApprovalVerifier {
  return {
    fingerprint: key === null ? null : keyFingerprint(key),
    macInfo: (mac) => ed.info(mac),
    verify(value, mac) {
      const kind = parseMac(mac);
      if (kind.scheme === 'ed25519') return ed.verify(value, mac);
      if (key === null || typeof mac !== 'string' || !MAC_FORMAT.test(mac)) return false;
      try { return timingSafeEqual(Buffer.from(macOf(key, value).slice(3), 'hex'), Buffer.from(mac.slice(3), 'hex')); } catch { return false; }
    },
  };
}

/** Blocks this thread for a short, bounded time (the key step is synchronous by design). */
function pauseMs(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function readKey(file: string): Result<Buffer | null> {
  if (!existsSync(file)) return ok(null);
  try {
    const text = readFileSync(file, 'utf8').trim();
    if (!KEY_PATTERN.test(text)) return fail(`approval key ${file} is malformed; move it aside to start a new key (earlier approvals will then read as unsigned)`);
    return ok(Buffer.from(text, 'hex'));
  } catch (e) {
    return fail(`approval key ${file} is unreadable: ${(e as Error).message}`);
  }
}

/** Read-only: never creates the key. With no key, nothing verifies (nothing has ever been signed). */
export function openApprovalVerifier(opts: ApprovalKeyOptions): Result<ApprovalVerifier> {
  const key = readKey(approvalKeyFile(opts));
  return key.ok ? ok(verifierFor(key.value, openEd25519Keys(opts))) : key;
}

/** The repair every "no key" failure names. */
const NO_KEY = (file: string): string => `this project has no approval key (${file}); run "arcfactory init" once to create and record it`;

/** Read-only: never creates the key. With no key, signing fails and names `arcfactory init` (N10: no signing path creates the key). */
export function openApprovalSigner(opts: ApprovalKeyOptions): Result<ApprovalSigner> {
  const file = approvalKeyFile(opts);
  const existing = readKey(file);
  if (!existing.ok) return existing;
  const k = existing.value;
  if (k === null) return fail(NO_KEY(file));
  return ok({ ...verifierFor(k, openEd25519Keys(opts)), fingerprint: keyFingerprint(k), sign: (value) => macOf(k, value) });
}

export interface CreatedKey { file: string; fingerprint: string }

/**
 * Writes a new random key (32 bytes, 0600) exclusively: it fails if a key file already exists, so it never replaces one and two
 * racers get exactly one winner. LOW LEVEL: it records nothing. `initApprovalKey` is the owner-facing step (key plus creation record).
 */
export function createApprovalKey(opts: ApprovalKeyOptions): Result<CreatedKey> {
  const file = approvalKeyFile(opts);
  const fresh = Buffer.from((opts.randomBytes ?? nodeRandomBytes)(32));
  if (fresh.length !== 32) return fail('approval key source returned the wrong number of bytes');
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${fresh.toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* not supported on every platform/filesystem */ }
  } catch (e) {
    return fail(`cannot create the approval key ${file}: ${(e as NodeJS.ErrnoException).code === 'EEXIST' ? 'a key already exists there' : (e as Error).message}`);
  }
  return ok({ file, fingerprint: keyFingerprint(fresh) });
}

/** Whether the key on disk is one `arcfactory init` recorded. Read-only (creates neither the key, the keys directory nor the state directory). */
export function inspectApprovalKey(opts: ApprovalKeyOptions): Result<KeyTrust> {
  const key = readKey(approvalKeyFile(opts));
  if (!key.ok) return key;
  const events = openRunLogReadOnly(opts.stateDir).read();
  if (!events.ok) return events;
  return ok(approvalKeyTrust(events.value, key.value === null ? null : keyFingerprint(key.value)));
}

export interface KeyInitInput extends ApprovalKeyOptions {
  clock: Clock;
  /** Move an existing key aside and start a fresh recorded one. Without it an existing key is never replaced. */
  rotate?: boolean;
}

export type KeyInitOutcome =
  | { kind: 'created'; keyFile: string; fingerprint: string; createdAt: string }
  /** A key `arcfactory init` recorded is already in place; nothing changed. */
  | { kind: 'unchanged'; keyFile: string; fingerprint: string; createdAt: string }
  /** A key exists that arcFactory did not record (or an unreadable one). It was NOT adopted and was left exactly as it was. */
  | { kind: 'refused'; keyFile: string; fingerprint: string | null; reason: string }
  | { kind: 'rotated'; keyFile: string; fingerprint: string; createdAt: string; movedTo: string; previousFingerprint: string | null };

const stamp = (d: Date): string => d.toISOString().replace(/[^0-9TZ]/g, '');

function moveAside(file: string, at: Date): Result<string> {
  for (let n = 0; n < 1000; n++) {
    const target = `${file}.replaced-${stamp(at)}${n === 0 ? '' : `-${n + 1}`}`;
    if (existsSync(target)) continue;
    try { renameSync(file, target); return ok(target); } catch (e) { return fail(`cannot move the approval key aside: ${(e as Error).message}`); }
  }
  return fail('cannot find a free name to move the approval key aside');
}

/**
 * The owner's explicit key step (`arcfactory init`): the ONLY code that creates an approval key. Creates it exclusively, then appends a
 * `key.created` record (fingerprint, time, createdBy 'arcfactory') to the project's private run log. An existing key that no record
 * names is refused, never adopted: it may have been made by another process before init ran. `rotate` renames such a key (or any key)
 * aside, never deletes it, and starts a recorded one; approvals signed by the old key then read as unverifiable.
 */
export function initApprovalKey(input: KeyInitInput): Result<KeyInitOutcome> {
  const keyFile = approvalKeyFile(input);
  let existing = readKey(keyFile);
  // A racing `init` creates the file exclusively and then writes its contents: for a moment the file exists but is empty, or (on Windows)
  // locked. That is not a malformed key. Look again briefly before treating an unreadable key as one.
  for (let i = 0; i < 10 && !existing.ok && input.rotate !== true; i += 1) { pauseMs(25); existing = readKey(keyFile); }
  const events = openRunLogReadOnly(input.stateDir).read();
  if (!events.ok) return events;
  const present = !existing.ok || existing.value !== null;
  let previous: string | null = null;
  let movedTo: string | null = null;
  if (present) {
    const fp = existing.ok && existing.value !== null ? keyFingerprint(existing.value) : null;
    const trust = approvalKeyTrust(events.value, fp);
    if (trust.state === 'recorded' && input.rotate !== true) return ok({ kind: 'unchanged', keyFile, fingerprint: trust.fingerprint, createdAt: trust.createdAt });
    if (input.rotate !== true) {
      const reason = trust.state === 'recorded' || trust.state === 'none' ? (existing.ok ? 'the approval key cannot be read' : existing.errors.join('; ')) : trust.reason;
      return ok({ kind: 'refused', keyFile, fingerprint: fp, reason });
    }
    const aside = moveAside(keyFile, input.clock.now());
    if (!aside.ok) return aside;
    previous = fp;
    movedTo = aside.value;
  }
  const made = createApprovalKey(input);
  if (!made.ok) {
    // Lost a race to another process that created the key between our read and our write: it is not ours, so it is not adopted.
    // The winner may still be writing its file (empty, or on Windows locked): look again briefly before giving up, as for the first read.
    let now = readKey(keyFile);
    for (let i = 0; i < 40 && !now.ok; i += 1) { pauseMs(25); now = readKey(keyFile); }
    if (now.ok && now.value !== null) {
      return ok({ kind: 'refused', keyFile, fingerprint: keyFingerprint(now.value), reason: 'another process created the key at the same moment; run "arcfactory init" again to see whether it was recorded' });
    }
    return made;
  }
  const opened = openRunStore(input.stateDir, input.clock);
  if (!opened.ok) return opened;
  const createdAt = input.clock.now().toISOString();
  opened.value.append({
    type: 'key.created', runId: 'project-key',
    data: { fingerprint: made.value.fingerprint, createdBy: 'arcfactory', createdAt, ...(previous !== null ? { rotatedFrom: previous } : {}) },
  });
  return ok(movedTo === null
    ? { kind: 'created', keyFile, fingerprint: made.value.fingerprint, createdAt }
    : { kind: 'rotated', keyFile, fingerprint: made.value.fingerprint, createdAt, movedTo, previousFingerprint: previous });
}
