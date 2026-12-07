import { createHmac, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../domain/digest.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

/**
 * Tamper-evident approvals.
 *
 * `arcfactory approve`, `plan approve` and `packet export --as` sign what they record with HMAC-SHA256 over the canonical JSON
 * of the whole recorded payload (the event data, including the waiting id it settles; MAC format `v2:<hex>`), using a random per-project key kept OUTSIDE the state directory and the maker workspaces
 * (`<arcfactory data root>/keys/<state dir name>.key`, mode 0600 where the platform supports it). Every consumer that reads an
 * approval back out of the run log verifies the MAC and treats an unsigned or invalid one as absent.
 *
 * What this is, honestly: it stops a maker (or any process) that can only WRITE to the run log from inventing an approval,
 * because it cannot compute the MAC without the key. It is NOT authentication of a person, and it does NOT stop other code
 * running as the same OS user that can read the key file; nothing in this repository can. Real containment of a maker
 * needs the runtime sandbox (docs/DESIGN.md, ADR-001).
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
  /** True only when `mac` is the valid MAC of exactly this value under this project's key. Missing key, missing or malformed mac: false. */
  verify(value: unknown, mac: unknown): boolean;
}
export interface ApprovalSigner extends ApprovalVerifier {
  sign(value: unknown): string;
}

export function approvalKeyFile(opts: Pick<ApprovalKeyOptions, 'stateDir' | 'keysDir'>): string {
  const state = path.resolve(opts.stateDir);
  const dir = opts.keysDir ?? path.join(path.dirname(path.dirname(state)), 'keys');
  return path.join(dir, `${path.basename(state)}.key`);
}

function macOf(key: Buffer, value: unknown): string {
  return `v2:${createHmac('sha256', key).update(DOMAIN).update(canonicalJson(value)).digest('hex')}`;
}

function verifierFor(key: Buffer | null): ApprovalVerifier {
  return {
    verify(value, mac) {
      if (key === null || typeof mac !== 'string' || !MAC_FORMAT.test(mac)) return false;
      try { return timingSafeEqual(Buffer.from(macOf(key, value).slice(3), 'hex'), Buffer.from(mac.slice(3), 'hex')); } catch { return false; }
    },
  };
}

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
  return key.ok ? ok(verifierFor(key.value)) : key;
}

/** Creates the key on first use (random 32 bytes, 0600), then signs. Safe against two processes racing to create it. */
export function openApprovalSigner(opts: ApprovalKeyOptions): Result<ApprovalSigner> {
  const file = approvalKeyFile(opts);
  const existing = readKey(file);
  if (!existing.ok) return existing;
  let key = existing.value;
  if (key === null) {
    const fresh = Buffer.from((opts.randomBytes ?? nodeRandomBytes)(32));
    if (fresh.length !== 32) return fail('approval key source returned the wrong number of bytes');
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${fresh.toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
      try { chmodSync(file, 0o600); } catch { /* not supported on every platform/filesystem */ }
      key = fresh;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return fail(`cannot create the approval key ${file}: ${(e as Error).message}`);
      const raced = readKey(file);
      if (!raced.ok) return raced;
      if (raced.value === null) return fail(`approval key ${file} disappeared while it was being created`);
      key = raced.value;
    }
  }
  const k = key;
  return ok({ ...verifierFor(k), sign: (value) => macOf(k, value) });
}
