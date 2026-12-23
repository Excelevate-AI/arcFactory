// Plan item 15: the proof packet as an in-toto Statement v1 inside a DSSE envelope, signed with the project's Ed25519 key.
// Specs read on 23 Dec 2026: in-toto attestation Statement v1 and Envelope layers, DSSE v1.0.2 (protocol.md).
//  - Statement: { _type: "https://in-toto.io/Statement/v1", subject: [{ name, digest }], predicateType: <URI>, predicate }.
//  - Envelope: DSSE { payloadType: "application/vnd.in-toto+json", payload: base64(Statement), signatures: [{ keyid, sig }] }.
//  - Signature: Sign(PAE(payloadType, payload)), PAE = "DSSEv1" SP LEN(type) SP type SP LEN(body) SP body; the algorithm is agreed out of band (here Ed25519).
// The predicate is arcFactory's own type. It is NOT a SLSA Provenance or SLSA Verification Summary predicate: those describe a build or a SLSA level,
// and arcFactory claims neither.
import { createHash } from 'node:crypto';
import { keyIdOf, verifyBytes } from '../seal/index.ts';
import type { PacketJson } from '../packet/index.ts';

export const STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';
export const PAYLOAD_TYPE = 'application/vnd.in-toto+json';
export const PREDICATE_TYPE = 'https://github.com/Excelevate-AI/arcFactory/blob/main/docs/ATTESTATION.md#proof-packet/v1';
export const ATTESTATION_FILE = 'attestation.intoto.json';

export interface Statement {
  _type: typeof STATEMENT_TYPE;
  subject: { name: string; digest: Record<string, string> }[];
  predicateType: typeof PREDICATE_TYPE;
  predicate: Record<string, unknown>;
}

export interface Envelope { payloadType: string; payload: string; signatures: { keyid: string; sig: string }[] }

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The statement for an exported packet. Subjects: the candidate commit, and the two packet files by digest. */
export function buildStatement(json: PacketJson, jsonText: string, markdown: string): Statement {
  return {
    _type: STATEMENT_TYPE,
    subject: [
      { name: 'candidate', digest: { gitCommit: json.candidate.head } },
      { name: 'proof-packet.json', digest: { sha256: sha256(jsonText) } },
      { name: 'proof-packet.md', digest: { sha256: sha256(markdown) } },
    ],
    predicateType: PREDICATE_TYPE,
    predicate: {
      schema: 'arcfactory.proof-packet.attestation/1',
      projectId: json.projectId,
      slice: json.slice.id,
      planRevision: json.planRevision,
      status: json.status,
      simulated: json.simulated,
      generatedAt: json.generatedAt,
      baseCommit: json.candidate.base,
      boundary: { verified: json.boundary.verified, simulated: json.boundary.simulated },
      checked: json.checked.map((c) => ({ kind: c.kind, what: c.what, result: c.result })),
      notChecked: json.notChecked.map((n) => ({ kind: n.kind, what: n.what, state: n.state, why: n.why })),
      limits: [
        'This states what arcFactory observed and recorded for this candidate. It is not a SLSA Provenance or a SLSA level, and not a statement that the code is safe or correct.',
        'ready_for_owner_review is not acceptance, a merge or a deployment.',
        'The signing key lives on the same machine as the run; a maker with the same OS user could read it unless the run is isolated (see docs/SIGNING.md).',
      ],
    },
  };
}

/** DSSE pre-authentication encoding of a payload type and body. */
export function pae(type: string, body: Uint8Array): Buffer {
  const t = Buffer.from(type, 'utf8');
  return Buffer.concat([Buffer.from(`DSSEv1 ${t.length} `, 'utf8'), t, Buffer.from(` ${body.length} `, 'utf8'), Buffer.from(body)]);
}

export interface EnvelopeSigner { keyId: string; signBytes(data: Uint8Array): string }

/** Signs the statement. The serialized body is exactly the bytes that are signed and shipped. */
export function signStatement(statement: Statement, signer: EnvelopeSigner): Envelope {
  const body = Buffer.from(JSON.stringify(statement), 'utf8');
  return { payloadType: PAYLOAD_TYPE, payload: body.toString('base64'), signatures: [{ keyid: signer.keyId, sig: signer.signBytes(pae(PAYLOAD_TYPE, body)) }] };
}

export type Verified = { ok: true; statement: Statement; keyid: string } | { ok: false; reason: string };

/** Verifies the envelope against a public key, then parses the same bytes it verified (never re-reads the envelope). The keyid is only a hint. */
export function verifyEnvelope(text: string, publicKeyPem: string): Verified {
  let env: unknown;
  try { env = JSON.parse(text); } catch { return { ok: false, reason: 'the attestation is not valid JSON' }; }
  if (typeof env !== 'object' || env === null) return { ok: false, reason: 'the attestation is not a DSSE envelope' };
  const e = env as Partial<Envelope>;
  if (e.payloadType !== PAYLOAD_TYPE) return { ok: false, reason: `unsupported payloadType (expected ${PAYLOAD_TYPE})` };
  if (typeof e.payload !== 'string' || !Array.isArray(e.signatures) || e.signatures.length === 0) return { ok: false, reason: 'the envelope has no payload or no signature' };
  const body = Buffer.from(e.payload, 'base64');
  const signed = pae(PAYLOAD_TYPE, body);
  const match = e.signatures.find((s) => typeof s?.sig === 'string' && verifyBytes(signed, s.sig, publicKeyPem));
  if (!match) return { ok: false, reason: 'no signature verifies against the given public key' };
  let statement: Statement;
  try { statement = JSON.parse(body.toString('utf8')) as Statement; } catch { return { ok: false, reason: 'the signed payload is not valid JSON' }; }
  if (statement._type !== STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE || !Array.isArray(statement.subject)) return { ok: false, reason: 'the signed payload is not an arcFactory proof-packet statement' };
  // The envelope's keyid is an unsigned hint; what is reported is the fingerprint of the key that actually verified.
  return { ok: true, statement, keyid: keyIdOf(publicKeyPem) };
}

/** The packet files must hash to the digests the signed statement names. */
export function checkSubjects(statement: Statement, files: { 'proof-packet.json': string; 'proof-packet.md': string }): string[] {
  const problems: string[] = [];
  for (const name of ['proof-packet.json', 'proof-packet.md'] as const) {
    const s = statement.subject.find((x) => x.name === name);
    if (!s || s.digest['sha256'] !== sha256(files[name])) problems.push(`${name} does not match the digest in the signed statement`);
  }
  return problems;
}
