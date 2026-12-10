// Adapted from VeriFact (MIT, same author). See NOTICE.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SealError } from './errors.ts';
import { readSealedKey, writeSealedKey } from './keySeal.ts';
import type { KeyMode, SealOptions } from './keySeal.ts';
import { generateSigningKeyPair, keyIdOf, signerFromPrivateKey } from './signer.ts';
import type { Signer, SigningKeyPair } from './signer.ts';

export const PUBLIC_KEY_FILE = 'ed25519.pub.pem';
export const SEALED_KEY_FILE = 'ed25519.sealed';

/** A directory that holds the key pair, plus how the private half is sealed. */
export interface KeyStoreOptions extends SealOptions {
  dir: string;
}

const files = (dir: string) => ({ pub: path.join(dir, PUBLIC_KEY_FILE), sealed: path.join(dir, SEALED_KEY_FILE) });

/**
 * Creates the key pair once. It never rotates an existing key: a half-present pair fails closed instead of being replaced. The seal
 * is read back and compared before the public key is published; a failed self-test removes the sealed file again.
 */
export async function ensureSigningKeys(opts: KeyStoreOptions): Promise<{ created: boolean; mode: KeyMode; keyId: string }> {
  const f = files(opts.dir);
  const hasPub = existsSync(f.pub);
  const hasSealed = existsSync(f.sealed);
  if (hasPub || hasSealed) {
    if (!(hasPub && hasSealed)) throw new SealError(`the key pair in ${opts.dir} is incomplete; refusing to regenerate over it`);
    const pair = await loadSigningKey(opts);
    return { created: false, mode: opts.mode, keyId: keyIdOf(pair.publicKeyPem) };
  }
  const pair = generateSigningKeyPair();
  await writeSealedKey(f.sealed, pair.privateKeyPem, opts);
  let roundTrip = false;
  try { roundTrip = (await readSealedKey(f.sealed, opts)) === pair.privateKeyPem; } catch { roundTrip = false; }
  if (!roundTrip) {
    rmSync(f.sealed, { force: true });
    throw new SealError('the sealed private key failed its round-trip self-test');
  }
  writeFileSync(f.pub, pair.publicKeyPem, { mode: 0o644, flag: 'wx' });
  return { created: true, mode: opts.mode, keyId: keyIdOf(pair.publicKeyPem) };
}

export function loadPublicKey(dir: string): string {
  const file = files(dir).pub;
  if (!existsSync(file)) throw new SealError(`no public key found in ${dir}`);
  return readFileSync(file, 'utf8');
}

/** Unseals the private key and checks that it matches the stored public key. Returns PEM text: prefer `loadSigner`. */
export async function loadSigningKey(opts: KeyStoreOptions): Promise<SigningKeyPair> {
  const publicKeyPem = loadPublicKey(opts.dir);
  const privateKeyPem = await readSealedKey(files(opts.dir).sealed, opts);
  let derived: string;
  try {
    derived = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    throw new SealError('the unsealed private key is not a valid key');
  }
  if (keyIdOf(derived) !== keyIdOf(publicKeyPem)) throw new SealError('the sealed private key does not match the stored public key');
  return { privateKeyPem, publicKeyPem };
}

/** Like `loadSigningKey` but returns a `Signer` that keeps the private key opaque. */
export async function loadSigner(opts: KeyStoreOptions): Promise<Signer> {
  return signerFromPrivateKey((await loadSigningKey(opts)).privateKeyPem);
}
