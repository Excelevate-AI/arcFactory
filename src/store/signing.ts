import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { formatEd25519Mac, parseMac, SIGNING_KEY_CREATED, signingKeyTrust } from '../domain/signingScheme.ts';
import type { MacInfo, SigningKeyTrust } from '../domain/signingScheme.ts';
import type { Clock } from '../domain/types.ts';
import { generateSigningKeyPair, keyIdOf, loadPublicKey, loadSigningKey, PUBLIC_KEY_FILE, readSealedKey, resolveKeyMode, SEALED_KEY_FILE, SealError, scrub, signerFromPrivateKey, verifyValue, writeSealedKey } from '../seal/index.ts';
import type { CommandRunner, KeyMode, Signer } from '../seal/index.ts';
import type { ApprovalKeyOptions, ApprovalSigner } from './approvalKey.ts';
import { openRunLogReadOnly, openRunStore } from './store.ts';

/**
 * The Ed25519 half of the signing integration (docs/SIGNING.md): where a project's Ed25519 key pair lives, how it is created once, how
 * records are signed with it and verified from the PUBLIC key alone. The HMAC half stays in `approvalKey.ts`, untouched.
 *
 * Layout: `<keys directory>/<state dir name>.ed25519/{ed25519.pub.pem, ed25519.sealed}`, beside the HMAC `<state dir name>.key`, outside the
 * repository and the maker workspaces. The private key is only ever in the sealed file (src/seal: dpapi, keychain or acl).
 */

/** How the sealing step is configured and, in tests, faked: dpapi and keychain go through an injected runner there, never a real one. */
export interface SealSettings {
  /** Seal with this mode. Absent: the mode recorded in the existing sealed file, else `ARCFACTORY_KEY_MODE`, else the platform default. */
  mode?: KeyMode;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
}

export function signingKeyDir(opts: Pick<ApprovalKeyOptions, 'stateDir' | 'keysDir'>): string {
  const state = path.resolve(opts.stateDir);
  const dir = opts.keysDir ?? path.join(path.dirname(path.dirname(state)), 'keys');
  return path.join(dir, `${path.basename(state)}.ed25519`);
}

/** The id that binds a sealed blob to this project (dpapi entropy, keychain item name): lowercase letters, digits and hyphens, from the state dir name. */
export function sealAccount(stateDir: string): string {
  return `af-${path.basename(path.resolve(stateDir)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 81).replace(/-+$/, '');
}

/** The sealing mode recorded inside an existing sealed file, or null when there is none or it is unreadable. Not secret: the envelope names its mode. */
function recordedMode(dir: string): KeyMode | null {
  try {
    const m = (JSON.parse(readFileSync(path.join(dir, SEALED_KEY_FILE), 'utf8')) as { mode?: unknown }).mode;
    return m === 'dpapi' || m === 'keychain' || m === 'acl' ? m : null;
  } catch { return null; }
}

function modeFor(dir: string, seal: SealSettings | undefined): Result<KeyMode> {
  const existing = recordedMode(dir);
  if (existing !== null) return ok(existing);
  if (seal?.mode !== undefined) return ok(seal.mode);
  try { return ok(resolveKeyMode(seal?.platform ?? process.platform, seal?.env ?? process.env)); } catch (e) { return fail(scrub((e as Error).message)); }
}

function sealOptions(opts: ApprovalKeyOptions & { seal?: SealSettings }, dir: string, mode: KeyMode) {
  return {
    dir, mode, account: sealAccount(opts.stateDir),
    ...(opts.seal?.platform ? { platform: opts.seal.platform } : {}), ...(opts.seal?.runner ? { runner: opts.seal.runner } : {}),
  };
}

// ---------- the wire format ----------

/** The signature domain names the key id: a signature made for one key id never verifies as another's, even over the same public key bytes. */
const domainFor = (keyId: string): string => `arcfactory.approval.signature/ed25519/v1 key=${keyId}`;

/** What is signed is the value as it is stored: its JSON round-trip (undefined fields dropped, as the log drops them), then strict canonical JSON. */
function normalize(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError('not a JSON value');
  return JSON.parse(text);
}

/** The MAC string for `value`: `ed25519:v1:<key id>:<signature>`. Throws if `value` is not JSON data. */
export function ed25519MacOf(signer: Pick<Signer, 'keyId' | 'signValue'>, value: unknown): string {
  return formatEd25519Mac(signer.keyId, signer.signValue(normalize(value), domainFor(signer.keyId)));
}

/**
 * Verifies an Ed25519 MAC from public keys alone (no secret, no sealed file, no run log). The key id in the MAC picks the public key; a
 * key id with no key in `publicKeys` is unknown and fails. Never throws.
 */
export function verifyEd25519Mac(value: unknown, mac: unknown, publicKeys: Iterable<string>): boolean {
  const p = parseMac(mac);
  if (p.scheme !== 'ed25519') return false;
  for (const pem of publicKeys) {
    let id: string;
    try { id = keyIdOf(pem); } catch { continue; }
    if (id !== p.keyId) continue;
    try { return verifyValue(normalize(value), p.signature, pem, domainFor(id)); } catch { return false; }
  }
  return false;
}

// ---------- reading the key (never creates anything) ----------

export interface Ed25519Keys {
  /** Key ids this project trusts for verification: a public key is present AND `arcfactory keys init` recorded it. */
  readonly keyIds: readonly string[];
  verify(value: unknown, mac: unknown): boolean;
  info(mac: unknown): MacInfo;
}

const NO_ED25519: Ed25519Keys = { keyIds: [], verify: () => false, info: infoFor([]) };

function infoFor(trusted: readonly string[]): (mac: unknown) => MacInfo {
  return (mac) => {
    const p = parseMac(mac);
    if (p.scheme === 'ed25519') return { scheme: 'ed25519', keyId: p.keyId, keyKnown: trusted.includes(p.keyId) };
    return { scheme: p.scheme };
  };
}

/**
 * The Ed25519 public key(s) this project trusts. Read-only and never throws: no key, an unreadable or malformed one, an unreadable log, or
 * a key with no creation record all give an empty set (every Ed25519 MAC then fails as unknown), never an error that blocks HMAC verification.
 */
export function openEd25519Keys(opts: ApprovalKeyOptions): Ed25519Keys {
  const dir = signingKeyDir(opts);
  const pubFile = path.join(dir, PUBLIC_KEY_FILE);
  if (!existsSync(pubFile)) return NO_ED25519;
  try {
    const pem = readFileSync(pubFile, 'utf8');
    const keyId = keyIdOf(pem);
    const events = openRunLogReadOnly(opts.stateDir).read();
    if (!events.ok || signingKeyTrust(events.value, keyId).state !== 'recorded') return NO_ED25519;
    return { keyIds: [keyId], verify: (value, mac) => verifyEd25519Mac(value, mac, [pem]), info: infoFor([keyId]) };
  } catch { return NO_ED25519; }
}

export interface SigningKeyState {
  dir: string;
  trust: SigningKeyTrust;
  publicKeyPem: string | null;
  /** The mode the sealed file records, when it exists and is readable. */
  mode: KeyMode | null;
  sealedPresent: boolean;
  /** Only one of the two files exists. */
  incomplete: boolean;
}

/** Read-only: creates neither the key, nor the keys directory, nor the state directory. */
export function inspectSigningKey(opts: ApprovalKeyOptions): Result<SigningKeyState> {
  const dir = signingKeyDir(opts);
  const pubFile = path.join(dir, PUBLIC_KEY_FILE);
  const hasPub = existsSync(pubFile);
  const sealedPresent = existsSync(path.join(dir, SEALED_KEY_FILE));
  const events = openRunLogReadOnly(opts.stateDir).read();
  if (!events.ok) return events;
  let publicKeyPem: string | null = null;
  let keyId: string | null = null;
  if (hasPub) {
    try { publicKeyPem = readFileSync(pubFile, 'utf8'); keyId = keyIdOf(publicKeyPem); } catch { return fail(`the Ed25519 public key ${pubFile} is unreadable or malformed`); }
  }
  return ok({ dir, trust: signingKeyTrust(events.value, keyId), publicKeyPem, mode: recordedMode(dir), sealedPresent, incomplete: hasPub !== sealedPresent });
}

// ---------- creating the key, once ----------

export interface SigningKeyInitInput extends ApprovalKeyOptions { clock: Clock; seal?: SealSettings }

export type SigningKeyInitOutcome =
  | { kind: 'created'; dir: string; keyId: string; publicKeyPem: string; mode: KeyMode; createdAt: string }
  /** A key `keys init` recorded is already in place; nothing changed. */
  | { kind: 'unchanged'; dir: string; keyId: string; publicKeyPem: string; mode: KeyMode | null; createdAt: string }
  /** A key pair exists that arcFactory did not record (or an incomplete or unreadable one). Left exactly as it was; never adopted, never replaced. */
  | { kind: 'refused'; dir: string; keyId: string | null; reason: string };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Exclusive creation of the lock directory. A second `keys init` waits for it, then sees the finished key and reports it unchanged. Two
 * racers therefore never both generate: this is what keeps the sealed key and the public key from belonging to different pairs.
 */
async function acquireLock(lock: string, waitMs: number): Promise<Result<() => void>> {
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      return ok(() => { try { rmdirSync(lock); } catch { /* already gone */ } });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return fail(`cannot lock ${lock}: ${(e as Error).message}`);
    }
    if (Date.now() - start > waitMs) return fail(`another "arcfactory keys init" holds ${lock}; if none is running, remove that empty directory and run it again`);
    await sleep(25);
  }
}

/**
 * The owner's explicit key step (`arcfactory keys init`): the ONLY code that creates the Ed25519 key. It never rotates and never
 * adopts: an existing pair is reported unchanged if its key id has a `signing.key.created` record, otherwise refused and left alone.
 * Order: generate in memory, append the creation record (key id, mode, time; never the key), seal the private key and read it back, then
 * publish the public key. A crash after sealing and before publishing is repaired by the next run (the public key is derived from the
 * sealed one, but only if the record names it).
 */
export async function initSigningKey(input: SigningKeyInitInput, waitMs = 20_000): Promise<Result<SigningKeyInitOutcome>> {
  const dir = signingKeyDir(input);
  const pubFile = path.join(dir, PUBLIC_KEY_FILE);
  const sealedFile = path.join(dir, SEALED_KEY_FILE);
  const refused = (keyId: string | null, reason: string): Result<SigningKeyInitOutcome> => ok({ kind: 'refused', dir, keyId, reason });
  const mode = modeFor(dir, input.seal);
  if (!mode.ok) return mode;
  try { mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 }); } catch (e) { return fail(`cannot create the keys directory: ${(e as Error).message}`); }
  const locked = await acquireLock(`${dir}.lock`, waitMs);
  if (!locked.ok) return locked;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const events = openRunLogReadOnly(input.stateDir).read();
    if (!events.ok) return events;
    const hasPub = existsSync(pubFile);
    const hasSealed = existsSync(sealedFile);
    const seal = sealOptions(input, dir, mode.value);
    if (hasPub && hasSealed) {
      let publicKeyPem: string;
      let keyId: string;
      try { publicKeyPem = readFileSync(pubFile, 'utf8'); keyId = keyIdOf(publicKeyPem); } catch { return refused(null, `the public key ${pubFile} is unreadable or malformed; it was left as it is`); }
      const trust = signingKeyTrust(events.value, keyId);
      if (trust.state === 'recorded') return ok({ kind: 'unchanged', dir, keyId, publicKeyPem, mode: recordedMode(dir), createdAt: trust.createdAt });
      return refused(keyId, trust.state === 'none' ? 'no key id' : trust.reason);
    }
    if (hasPub) return refused(null, `the key pair in ${dir} is incomplete (the sealed private key is missing); refusing to create another over it`);
    if (hasSealed) {
      // Only the sealed file: a crash between sealing and publishing. Repair only if the sealed key is one a creation record names.
      let publicKeyPem: string;
      try {
        const priv = await readSealedKey(sealedFile, seal);
        publicKeyPem = signerFromPrivateKey(priv).publicKeyPem;
      } catch (e) { return refused(null, `the key pair in ${dir} is incomplete and its sealed key cannot be read (${scrub((e as Error).message)}); refusing to create another over it`); }
      const keyId = keyIdOf(publicKeyPem);
      const trust = signingKeyTrust(events.value, keyId);
      if (trust.state !== 'recorded') return refused(keyId, `the key pair in ${dir} is incomplete and its sealed key has no creation record; refusing to adopt it`);
      writeFileSync(pubFile, publicKeyPem, { mode: 0o644, flag: 'wx' });
      return ok({ kind: 'created', dir, keyId, publicKeyPem, mode: mode.value, createdAt: trust.createdAt });
    }

    const pair = generateSigningKeyPair();
    const keyId = keyIdOf(pair.publicKeyPem);
    const opened = openRunStore(input.stateDir, input.clock);
    if (!opened.ok) return opened;
    const createdAt = input.clock.now().toISOString();
    opened.value.append({ type: SIGNING_KEY_CREATED, runId: 'project-key', data: { keyId, mode: mode.value, createdBy: 'arcfactory', createdAt } });
    await writeSealedKey(sealedFile, pair.privateKeyPem, seal);
    let roundTrip = false;
    try { roundTrip = (await readSealedKey(sealedFile, seal)) === pair.privateKeyPem; } catch { roundTrip = false; }
    if (!roundTrip) {
      rmSync(sealedFile, { force: true });
      return fail('the sealed private key failed its round-trip self-test; nothing was kept');
    }
    writeFileSync(pubFile, pair.publicKeyPem, { mode: 0o644, flag: 'wx' });
    try { chmodSync(pubFile, 0o644); } catch { /* not supported everywhere */ }
    return ok({ kind: 'created', dir, keyId, publicKeyPem: pair.publicKeyPem, mode: mode.value, createdAt });
  } catch (e) {
    return fail(`the Ed25519 key was not created: ${e instanceof SealError ? e.message : scrub((e as Error).message)}`);
  } finally {
    locked.value();
  }
}

// ---------- signing ----------

export interface LoadedEd25519Signer { signer: Signer; keyId: string; mode: KeyMode; createdAt: string; publicKeyPem: string }

/**
 * Unseals the private key for signing. Only for a key `keys init` recorded: an unrecorded or replaced key is refused here exactly as
 * the HMAC path refuses it. The failure text names no key material.
 */
export async function loadEd25519Signer(opts: ApprovalKeyOptions & { seal?: SealSettings }): Promise<Result<LoadedEd25519Signer>> {
  const state = inspectSigningKey(opts);
  if (!state.ok) return state;
  const s = state.value;
  if (s.trust.state === 'none') return fail(`this project has no Ed25519 signing key (${s.dir}); run "arcfactory keys init" once to create and record it`);
  if (s.trust.state !== 'recorded') return fail(s.trust.reason);
  if (s.incomplete || s.publicKeyPem === null) return fail(`the Ed25519 key pair in ${s.dir} is incomplete`);
  const mode = modeFor(s.dir, opts.seal);
  if (!mode.ok) return mode;
  try {
    const pair = await loadSigningKey({ ...sealOptions(opts, s.dir, mode.value) });
    const signer = signerFromPrivateKey(pair.privateKeyPem);
    if (signer.keyId !== s.trust.keyId) return fail('the sealed private key does not match the recorded key id');
    return ok({ signer, keyId: signer.keyId, mode: mode.value, createdAt: s.trust.createdAt, publicKeyPem: loadPublicKey(s.dir) });
  } catch (e) {
    return fail(`the Ed25519 signing key could not be unsealed: ${e instanceof SealError ? e.message : scrub((e as Error).message)}`);
  }
}

/**
 * An `ApprovalSigner` over an unsealed Ed25519 key, so every signing site (`signer.sign(payload)`) works unchanged. Its `fingerprint` is the
 * first 16 hex characters of the key id (an identifier, never key material); it verifies Ed25519 records only.
 */
export function ed25519ApprovalSigner(signer: Signer, keys: Ed25519Keys): ApprovalSigner {
  return { fingerprint: signer.keyId.slice(0, 16), verify: (value, mac) => keys.verify(value, mac), macInfo: (mac) => keys.info(mac), sign: (value) => ed25519MacOf(signer, value) };
}
