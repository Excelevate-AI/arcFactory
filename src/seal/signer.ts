// Adapted from VeriFact (MIT, same author). See NOTICE.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { sha256Hex } from '../domain/digest.ts';
import { canonicalize } from './canonicalJson.ts';
import { SealError } from './errors.ts';

export interface SigningKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
}

export function generateSigningKeyPair(): SigningKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function ed25519Private(privateKeyPem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    // The underlying message is dropped on purpose: it must never be able to carry key bytes.
    throw new SealError('signing key is not a valid private key');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new SealError('signing key is not Ed25519');
  return key;
}

/** A detached Ed25519 signature, base64. Throws `SealError` for a key that is not an Ed25519 private key (the message never includes it). */
export function signBytes(data: Uint8Array, privateKeyPem: string): string {
  return sign(null, data, ed25519Private(privateKeyPem)).toString('base64');
}

/** Never throws: any malformed key or signature is a failed verification. Accepts only the canonical 64-byte base64 form. */
export function verifyBytes(data: Uint8Array, signatureB64: string, publicKeyPem: string): boolean {
  try {
    if (typeof signatureB64 !== 'string') return false;
    const sigText = signatureB64.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(sigText)) return false;
    const sig = Buffer.from(sigText, 'base64');
    if (sig.length !== 64 || sig.toString('base64') !== sigText) return false;
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, data, key, sig);
  } catch {
    return false;
  }
}

/** The bytes that are signed for a JSON value: `<domain>\n` and then its strict canonical JSON. The domain separates what a signature means. */
function payloadBytes(value: unknown, domain: string): Buffer {
  if (domain === '' || /[\r\n]/.test(domain)) throw new SealError('signing domain must be a non-empty single line');
  return Buffer.from(`${domain}\n${canonicalize(value)}`, 'utf8');
}

/** Signs a JSON value (strict canonical form, so key order does not matter and anything that is not plain JSON throws). */
export function signValue(value: unknown, privateKeyPem: string, domain: string): string {
  return signBytes(payloadBytes(value, domain), privateKeyPem);
}

/** Never throws: a value that cannot be canonicalised, a wrong domain, key or signature is `false`. */
export function verifyValue(value: unknown, signatureB64: string, publicKeyPem: string, domain: string): boolean {
  try {
    return verifyBytes(payloadBytes(value, domain), signatureB64, publicKeyPem);
  } catch {
    return false;
  }
}

/** SHA-256 of the DER SubjectPublicKeyInfo, 64 hex characters. Identifies a key; it does not let anyone sign. */
export function keyIdOf(publicKeyPem: string): string {
  return sha256Hex(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }));
}

/**
 * A signer that holds the private key as an opaque key object. It has no property from which the key can be read, so logging it,
 * `JSON.stringify`, or an inspected error shows the public key and key id only.
 */
export interface Signer {
  readonly keyId: string;
  readonly publicKeyPem: string;
  signBytes(data: Uint8Array): string;
  signValue(value: unknown, domain: string): string;
}

export function signerFromPrivateKey(privateKeyPem: string): Signer {
  const key = ed25519Private(privateKeyPem);
  const publicKeyPem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
  const keyId = keyIdOf(publicKeyPem);
  return Object.freeze({
    keyId,
    publicKeyPem,
    signBytes: (data: Uint8Array) => sign(null, data, key).toString('base64'),
    signValue: (value: unknown, domain: string) => sign(null, payloadBytes(value, domain), key).toString('base64'),
  });
}
