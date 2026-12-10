import type { Iso, RunEvent } from './types.ts';

/**
 * Signing schemes (docs/SIGNING.md). A signed record carries one string, its `approvalMac` (or `receiptMac`), and that string names the
 * scheme and, for Ed25519, the key:
 *
 *   hmac     `v2:<64 hex>`                          HMAC-SHA256 under the project's approval key (store/approvalKey.ts). Valid forever.
 *   ed25519  `ed25519:v1:<key id>:<base64 signature>`  Ed25519 under a key id (SHA-256 of the public key). Verifies from the public key alone.
 *
 * Pure: no file, key or clock is read here.
 */
export type SigningScheme = 'hmac' | 'ed25519';

const HMAC_MAC = /^v2:[0-9a-f]{64}$/;
const ED25519_MAC = /^ed25519:v1:([0-9a-f]{64}):([A-Za-z0-9+/]{86}==)$/;
export const KEY_ID = /^[0-9a-f]{64}$/;

export type ParsedMac = { scheme: 'hmac' } | { scheme: 'ed25519'; keyId: string; signature: string } | { scheme: null };

/** What a MAC string claims to be. `scheme: null`: it is neither format (missing, truncated, wrong type, or any other prefix). */
export function parseMac(mac: unknown): ParsedMac {
  if (typeof mac !== 'string') return { scheme: null };
  if (HMAC_MAC.test(mac)) return { scheme: 'hmac' };
  const m = ED25519_MAC.exec(mac);
  return m ? { scheme: 'ed25519', keyId: m[1]!, signature: m[2]! } : { scheme: null };
}

export function formatEd25519Mac(keyId: string, signatureB64: string): string {
  return `ed25519:v1:${keyId}:${signatureB64}`;
}

/** The ledger-facing description of a MAC: which scheme, and for Ed25519 whether the key id is one this project trusts. */
export interface MacInfo {
  scheme: SigningScheme | null;
  keyId?: string;
  /** Ed25519 only: a trusted public key for this key id is present (and `arcfactory keys init` recorded it). False: the key id is unknown. */
  keyKnown?: boolean;
}

/** The event type `arcfactory keys init` records for the Ed25519 key (public facts only: key id, sealing mode, time). */
export const SIGNING_KEY_CREATED = 'signing.key.created';
/** The event type `arcfactory keys select` records. Signed with the Ed25519 key. */
export const SIGNING_SCHEME_SELECTED = 'signing.scheme.selected';
export const SELECTION_FORMAT = 'arcfactory.signing.scheme/1';

interface KeyRecord { keyId: string; mode: string; createdAt: Iso }

export function signingKeyRecords(events: readonly RunEvent[]): KeyRecord[] {
  const out: KeyRecord[] = [];
  for (const e of events) {
    if (e.type !== SIGNING_KEY_CREATED) continue;
    const id = e.data['keyId'];
    if (typeof id !== 'string' || !KEY_ID.test(id) || e.data['createdBy'] !== 'arcfactory') continue;
    const at = e.data['createdAt'];
    const mode = e.data['mode'];
    out.push({ keyId: id, mode: typeof mode === 'string' ? mode : 'unknown', createdAt: typeof at === 'string' && at !== '' ? at : e.ts });
  }
  return out;
}

/**
 * Whether the Ed25519 key on disk is the one `arcfactory keys init` recorded (the counterpart of `approvalKeyTrust` for HMAC).
 *   none        no key pair exists.
 *   recorded    its key id equals a `signing.key.created` record; records signed by it may be honoured.
 *   unrecorded  a key exists and the log holds no creation record at all: another process may have made it first.
 *   replaced    creation records exist, none for this key id.
 *
 * Same limit as the HMAC check: this notices a key made by a process that cannot write the run log; a same-user process that can
 * write both the key files and the log is not stopped (docs/SIGNING.md).
 */
export type SigningKeyTrust =
  | { state: 'none' }
  | { state: 'recorded'; keyId: string; mode: string; createdAt: Iso }
  | { state: 'unrecorded'; keyId: string; reason: string }
  | { state: 'replaced'; keyId: string; recorded: string[]; reason: string };

export const SIGNING_KEY_UNTRUSTED = 'the Ed25519 signing key was not created by arcfactory keys init, or was replaced';

export function signingKeyTrust(events: readonly RunEvent[], keyId: string | null): SigningKeyTrust {
  if (keyId === null) return { state: 'none' };
  const records = signingKeyRecords(events);
  const match = [...records].reverse().find((r) => r.keyId === keyId);
  if (match) return { state: 'recorded', keyId, mode: match.mode, createdAt: match.createdAt };
  if (records.length === 0) return { state: 'unrecorded', keyId, reason: `${SIGNING_KEY_UNTRUSTED} (key ${keyId.slice(0, 16)} has no creation record)` };
  const recorded = [...new Set(records.map((r) => r.keyId))];
  return { state: 'replaced', keyId, recorded, reason: `${SIGNING_KEY_UNTRUSTED} (key ${keyId.slice(0, 16)}; keys init recorded ${recorded.map((k) => k.slice(0, 16)).join(', ')})` };
}

/** What a scheme selection's signature covers: the scheme chosen, its place in the sequence of selections, the key that signed it and the time. */
export function schemeSelectionPayload(sel: { scheme: SigningScheme; ordinal: number; keyId: string; at: string }): unknown {
  return { format: SELECTION_FORMAT, scheme: sel.scheme, ordinal: sel.ordinal, keyId: sel.keyId, at: sel.at };
}

export interface SchemeSelection { seq: number; scheme: SigningScheme; ordinal: number; keyId: string; at: string }
export interface IgnoredSelection { seq: number; reason: string }

/**
 * Which scheme NEW approvals use, as the run log says. The default is HMAC: with no valid selection nothing changes for an existing project.
 * A `signing.scheme.selected` event counts only when its MAC is an Ed25519 MAC that verifies over its payload (so choosing OR leaving
 * Ed25519 needs the sealed private key) and its `ordinal` is exactly the next one (so an old, validly signed selection cannot be
 * replayed later to switch back). Anything else is ignored and listed in `ignored`.
 */
export interface SchemeTimeline {
  /** The scheme in force after the last valid selection. */
  current: SigningScheme;
  selections: SchemeSelection[];
  ignored: IgnoredSelection[];
  /** The scheme in force for a record appended at event number `seq`: the last valid selection before it. */
  schemeAt(seq: number): SigningScheme;
}

export function readSchemeTimeline(events: readonly RunEvent[], verify: (payload: unknown, mac: unknown) => boolean): SchemeTimeline {
  const selections: SchemeSelection[] = [];
  const ignored: IgnoredSelection[] = [];
  for (const e of events) {
    if (e.type !== SIGNING_SCHEME_SELECTED) continue;
    const { scheme, ordinal, keyId, at, selectionMac } = e.data;
    const bad = (reason: string): void => { ignored.push({ seq: e.seq, reason }); };
    if (scheme !== 'hmac' && scheme !== 'ed25519') { bad('unknown scheme'); continue; }
    if (!Number.isInteger(ordinal) || typeof keyId !== 'string' || !KEY_ID.test(keyId) || typeof at !== 'string' || at === '') { bad('malformed record'); continue; }
    const parsed = parseMac(selectionMac);
    if (parsed.scheme !== 'ed25519' || parsed.keyId !== keyId) { bad('not signed with the Ed25519 key it names'); continue; }
    if (ordinal !== selections.length + 1) { bad(`out of sequence (expected ${selections.length + 1}, got ${String(ordinal)}): a replayed or edited record`); continue; }
    if (!verify(schemeSelectionPayload({ scheme, ordinal: ordinal as number, keyId, at }), selectionMac)) { bad('signature does not verify, or its key is unknown'); continue; }
    selections.push({ seq: e.seq, scheme, ordinal: ordinal as number, keyId, at });
  }
  return {
    current: selections.length === 0 ? 'hmac' : selections[selections.length - 1]!.scheme,
    selections, ignored,
    schemeAt(seq) {
      let s: SigningScheme = 'hmac';
      for (const sel of selections) { if (sel.seq < seq) s = sel.scheme; else break; }
      return s;
    },
  };
}
