# Proof-packet attestation

When you export a proof packet and your project signs with Ed25519 (`arcfactory keys select ed25519`), the export also writes `attestation.intoto.json` beside the packet. It is listed in the manifest you confirm.

## What it is

- An [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) in a [DSSE v1.0.2](https://github.com/secure-systems-lab/dsse/blob/v1.0.2/protocol.md) envelope (`payloadType` `application/vnd.in-toto+json`). Any in-toto or DSSE verifier can parse the envelope; the signature is Ed25519 over `PAE(payloadType, payload)`, and the `keyid` is only a hint.
- Subjects: the candidate commit (`gitCommit`), `proof-packet.json` and `proof-packet.md` (`sha256`).
- Predicate type: `https://github.com/Excelevate-AI/arcFactory/blob/main/docs/ATTESTATION.md#proof-packet/v1` (this page). The predicate carries the status, the plan revision, whether the run was simulated, whether the boundary was verified, and the packet's "Checked" and "Not checked" lists.

## What it is not

- **Not SLSA.** It is not a SLSA Provenance predicate (that describes a build) and not a SLSA Verification Summary (that states a SLSA level). arcFactory claims neither, so it uses its own predicate type instead of borrowing theirs.
- Not a statement that the code is correct or safe, and `ready_for_owner_review` is not acceptance, a merge or a deployment.
- Not Sigstore. There is no keyless signing and no transparency log; that would need a network service and is not built.
- The key is the project's own Ed25519 key. A maker running as the same OS user can read it unless the run is isolated (see `docs/SIGNING.md`), so the attestation is only as strong as that isolation.
- With HMAC signing (the default) no attestation is written: nobody without the secret could verify it.

- No freshness, revocation or key-rotation check: an old attestation stays verified after you later find a problem. The signature says what was signed, not that it is still your view.

## Checking one

`arcfactory attest verify <exported directory> [--key public-key.pem]` checks the signature, then that `proof-packet.json` and `proof-packet.md` hash to the signed digests. `manifest.json` is not covered (it lists the attestation itself, so it cannot be signed by it). The key it prints is the fingerprint of the key that verified, never the envelope's unsigned `keyid` label. Without `--key` it uses this project's recorded public key; to check someone else's export, pass their public key (from `arcfactory keys status --json`) that you obtained another way. It is read-only and makes no network call.

## Specs read (23 Dec 2026)

in-toto attestation `spec/v1/statement.md` and `envelope.md`, `spec/predicates/provenance.md` and `vsa.md` (type URIs only), and DSSE `protocol.md` v1.0.2 including its test vector (checked in `test/attest/attest.test.ts`). The SLSA site itself was not reachable from the build environment, so the SLSA Provenance and VSA schemas were not read in full; nothing here depends on them.
