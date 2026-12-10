# Signing: HMAC and Ed25519

**Status: built and tested on 10 December 2026 (PR4, workstream G4). Gate 4 is not met, and nothing here closes N9 or N10.** Ed25519 is an **additional** signing scheme beside HMAC. It is off until the owner turns it on, it rewrites nothing, and every record that was signed with HMAC keeps verifying.

## What it adds, and what it does not

What a signed approval or receipt gains when it is signed with the Ed25519 key:

- **A verifier that needs no secret.** An Ed25519 record verifies from the public key alone. HMAC verification needs the same key that signs, so whoever can verify an HMAC record can also forge one.
- **A key id on every record.** The record names the key that signed it (the SHA-256 of the public key). A record that names a key this project does not know is rejected.
- **A sealed-at-rest private key.** The private key is stored only in a sealed file (`dpapi`, `keychain` or `acl`, below), never in the run log, never printed, never in an error message.

What it does **not** do, stated plainly:

- **It does not stop a maker that runs as the same operating-system user as the owner.** With `acl` the sealed file is an owner-only file: it keeps other accounts out, and code running as the owner reads it like any other file of the owner's. `dpapi` (Windows, current-user scope) and `keychain` (macOS, a wrapping secret in the login Keychain) bind the key to the user's session, and code running as that user can ask the operating system to unseal it. So N9 (a maker that can read the signing key can sign its own approval) and N10 (a maker that creates the key first controls later signatures) stay open against a same-user maker exactly as they were with HMAC. Closing them needs an isolated maker runner that cannot see the key (ADR-004, `docs/ISOLATION.md`), not a different algorithm.
- It does not authenticate a person. `--as` is still an assertion by whoever types it; the human-presence rules of the approve commands (a named human, a terminal and a typed "yes", or the flags those commands already had) are unchanged.
- It does not make an old HMAC record stronger. HMAC records stay exactly as trustworthy as before, and an HMAC key that a maker can read still lets that maker forge HMAC records (the reason to opt in is to take the HMAC key out of the path of **new** approvals, see downgrade protection).

## The two schemes on the wire

Every signed record carries one string (`approvalMac`, or `receiptMac` for a boundary receipt). The string names its scheme:

| Scheme | String | Covers | Needs to verify |
|---|---|---|---|
| `hmac` | `v2:<64 hex>` | HMAC-SHA256 over the lenient canonical JSON of the record, domain `arcfactory.approval.mac/2` (unchanged) | the project's HMAC approval key (`<data root>/keys/<state dir>.key`) |
| `ed25519` | `ed25519:v1:<key id>:<base64 signature>` | an Ed25519 signature over `<domain>\n` and the strict canonical JSON (`src/seal`) of the record's JSON form; the domain names the key id | the public key whose SHA-256 is `<key id>` |

Verification dispatches on the string: anything that is neither format is rejected, an Ed25519 string is checked only against Ed25519 keys, an HMAC string only against the HMAC key. A scheme label cannot be swapped: an Ed25519 signature relabelled `v2:` is not a valid HMAC MAC, an HMAC MAC relabelled `ed25519:` is not a valid signature, and a key id swapped for another is either unknown or does not verify (the key id is inside the signed domain).

What is signed is the record as it is stored: its JSON round trip (a field that is `undefined` is absent, as it is in the log), then strict canonical JSON. The payload of each record kind is the same one HMAC covers (`approvalSignedPayload`, `planApprovalPayload`, `requirementsApprovalPayload`, `judgeSuiteApprovalPayload`, `boundaryReceiptPayload`), each under its own format tag, so a signature for one kind is not valid for another.

## Commands

```text
arcfactory keys init
arcfactory keys status [--json] [--check]
arcfactory keys select ed25519|hmac
```

- **`keys init`** creates the project's key pair **once**. The private key is sealed (`ARCFACTORY_KEY_MODE`: `dpapi` on Windows and `keychain` on macOS by default, `acl` anywhere; on Linux it must be set to `acl` explicitly, or the command fails and says so). The public key sits beside it, outside the repository, in `<data root>/keys/<state dir name>.ed25519/`. A creation record (key id, sealing mode, time; never the key) is appended to the private run log first. It prints the key id and the **public** key. It never rotates, never replaces and never adopts: a key pair that already exists but has no creation record is refused and left exactly as it is, and an existing recorded one is reported unchanged. Two `keys init` running at once make one key, not two (an exclusive lock directory; tested in-process and across processes). It does **not** change which scheme new approvals use.
- **`keys status`** prints the scheme new approvals use, the key id and public key, the sealing mode and what that mode does and does not protect, and whether the HMAC key is in place. `--check` also unseals the private key once, in memory, to prove it can sign. Read-only.
- **`keys select`** chooses which scheme **new** approvals use. The default is `hmac`.

There is no rotation command. Before Ed25519 is selected, a signing key that is lost or compromised is replaced by moving the key directory aside yourself and running `keys init` again; records signed by the old key then name a key id this project no longer knows, so they stop verifying (the same consequence as `arcfactory init --rotate-key` for HMAC). After Ed25519 has been selected that is no longer possible: see "Key unavailable after the opt-in" below, and `keys init` refuses. Nothing deletes a signing key for you except `arcfactory clean`, which removes this project's key directory together with its state and its HMAC key, after the same listing and confirmation it always had.

## The setting, and downgrade protection

Which scheme new approvals use is not a file that anyone could flip. It is a sequence of `signing.scheme.selected` events in the private run log. An event counts only when:

1. its `selectionMac` is an Ed25519 MAC that verifies over its payload (scheme, ordinal, key id, time) under a key this project trusts, so **both choosing Ed25519 and going back to HMAC need the sealed private key**; and
2. its `ordinal` is exactly the next one, so an old, validly signed selection cannot be replayed later to switch back.

With no valid selection the scheme is `hmac`: nothing changes for an existing project. The rules once the owner has selected `ed25519`:

- **Signing refuses to use HMAC.** Every signing command (`plan approve`, `requirements approve`, `judge approve`, `approve`, `packet export --as`, `boundary-check`) signs with the Ed25519 key. If that key cannot be used (sealed file missing or damaged, no creation record, unseal failed) the command stops with the reason and records nothing; it **never falls back to HMAC**.
- **A new HMAC record is not believed.** The ledger judges each record by its own scheme and by the scheme in force when it was appended: an HMAC-signed approval, requirements approval, suite approval or plan approval whose event number is after the opt-in is listed as ignored with the reason `scheme_downgrade` (status shows it) and approves nothing. HMAC records from **before** the opt-in stay valid. This is what takes the HMAC key out of the path of new approvals: someone holding only the HMAC key cannot forge one after the opt-in.
- **Going back is explicit.** `keys select hmac` needs the Ed25519 key, a terminal and a typed "yes"; there is no flag that skips the confirmation. The choice is recorded, signed with the Ed25519 key. HMAC records after it are believed again.
- **An unknown key id is rejected.** An Ed25519 record counts only when its key id is one this project trusts: the public key file is present **and** `keys init` recorded that key id. A record signed by any other key, even with a perfectly valid signature for the key it names, is ignored (`key_unrecorded`). The HMAC key's own trust check (a key `arcfactory init` did not record, N10) applies to HMAC records only, and does not void Ed25519 records.

## Where each scheme is signed and verified

| Site | Signs | Verifies | Ed25519 |
|---|---|---|---|
| `plan approve` (`plan.approved`) | `src/cli/commands/plan.ts` | ledger (`planApprovals`) | converted, tested |
| `requirements approve` (`requirements.approved`) | `src/cli/commands/requirements.ts` | ledger (`requirementsApprovals`) | converted, tested |
| `judge approve` (`judge.suite.approved`) | `src/cli/commands/judge.ts` | ledger (`judgeSuiteApprovals`) | converted, tested |
| `approve <waiting id>` (`approval.granted`) | `src/cli/commands/approve.ts` | ledger (`approvals`, `settles`) | converted, tested |
| `packet export --as` (`approval.granted`) | `src/cli/commands/packet.ts` | ledger | converted, tested |
| `boundary-check` (`boundary.receipt`) | `src/cli/commands/boundary-check.ts` | `readBoundaryReceipts` (`src/boundary`) | converted at signing, tested; see the limits |
| scheme selection (`signing.scheme.selected`) | `src/cli/commands/keys.ts` | ledger timeline | Ed25519 only, by design |
| the demo's own approvals | `src/demo/*` (a throwaway key in a temporary directory) | the same ledger | **not converted**: the demo simulates an owner with its own HMAC key and is not a project |
| `key.created`, `signing.key.created` (key trust) | not signed: unsigned records of public facts, a detective control | `approvalKeyTrust`, `signingKeyTrust` | not applicable; a same-user process that can write the log can forge them (N10) |

Every signing command goes through one function (`signerFor` in `src/cli/approvals.ts`) and every read goes through one verifier (`openApprovalVerifier`), so a site cannot sign with a scheme the project did not select or verify a scheme it does not know.

## Migration

Nothing is rewritten and nothing is re-signed. To move a project:

1. `arcfactory keys init` (once; set `ARCFACTORY_KEY_MODE=acl` on Linux).
2. `arcfactory keys status`, and keep the key id and public key somewhere the maker cannot write.
3. `arcfactory keys select ed25519`. From then on new approvals are Ed25519, a new HMAC approval is refused, and the HMAC records you already have keep verifying for as long as the HMAC key exists.

`keys init` and `keys status` print this message. To leave, `arcfactory keys select hmac`.

## Key unavailable after the opt-in (fail closed)

A selection of `ed25519` stays in force even when the key that signed it can no longer be checked. If the run log holds a `signing.scheme.selected` event for `ed25519`, in sequence, naming a key id that `keys init` recorded (a `signing.key.created` record), and that key's files are no longer available here (the public key file, or both files, were removed or replaced), the project reads as **ed25519, key unavailable**:

- **Signing refuses.** Every signing command stops with "this project selected Ed25519 and its key ... is no longer available here ... will not fall back to HMAC" and records nothing.
- **HMAC approvals recorded after that selection stay ignored** (`scheme_downgrade`), exactly as if the key were present. Approvals made before the selection keep verifying; Ed25519 records signed by the lost key do not verify (the key is not known), and are reported as such.
- **`arcfactory keys status`** prints `Scheme for new approvals: ed25519, key unavailable: BLOCKED` and the repair; `keys status --json` carries `"blocked": true` and a `repair` string. **`arcfactory doctor`** reports the signing line as `blocked` with the same repair, and the project cannot be admitted.
- **`keys init` is refused** while blocked. A new key has a different key id and cannot verify the old selection, so creating one would only hide the problem. `keys select hmac` cannot help either: leaving Ed25519 needs the Ed25519 key.
- **Repair:** restore the Ed25519 key directory (the key id in `keys status` names it: `<data root>/keys/<state dir name>.ed25519/`), after which everything verifies again; or run `arcfactory clean` (it removes this project's state, including the log that holds the selection, and both keys), run `arcfactory init`, and approve again from the start. The project is then an HMAC project until it opts in again.

Why this cannot be abused to downgrade. The only thing the rule changes is that an unverifiable selection can now count **for** Ed25519, never against it. An unverifiable `hmac` selection is always ignored (it never lowers the scheme), and a selection that is out of sequence, replayed, unsigned or signed with the HMAC key is ignored whether the key is present or not. Someone who can only append to the run log can therefore append a fake `ed25519` selection naming a recorded key id; while that key is present the fake fails its signature and is ignored, and while the key is unavailable it makes the project refuse to sign. That is a **denial of service** (cured by restoring the key, or by `arcfactory clean`), and never a downgrade: no fake record can make an HMAC approval count. A fake naming a key id that was never recorded is ignored, so it cannot even block. In the same way an ignored fake takes no ordinal: the owner's next real selection is still the next one.

One consequence to know: if the owner had returned to HMAC (`keys select hmac`) and the key files are later deleted, the `hmac` selection can no longer be verified and is ignored, so the project reads as ed25519, key unavailable, and is blocked until the key is restored or `arcfactory clean` is run. That is a false block, chosen over the alternative (an unverifiable selection that lets the scheme drop to HMAC).

## Limits

- **Same-user code is not stopped** (above). Of the three sealing modes only `acl` was exercised against a real file here, on Linux; `dpapi` and `keychain` were exercised only through injected fake runners (a fake `powershell` and a fake `security`), never on Windows or macOS. The Windows 11 and macOS runs are owed.
- **Boundary receipts are protected against downgrade when signed, not when read.** `boundary-check` will not sign a receipt with HMAC after the opt-in, but `readBoundaryReceipts` (`src/boundary`) takes only a verifier, not the log's scheme timeline, so an HMAC receipt appended after the opt-in by someone holding the HMAC key would still verify there. It also applies the HMAC key's trust check to every receipt, so an Ed25519 receipt is refused if the HMAC key is unrecorded. Both are one change in `src/boundary/receipt.ts`, left to the boundary workstream.
- **Losing the key after the opt-in fails closed** (see the next section). Deleting the key files cannot turn a project that selected Ed25519 back into an HMAC one: it makes it blocked, not weaker. This is still a file operation by whoever owns the key directory, so it is the same class as the other N9 and N10 limits in one respect: someone with that access can stop approvals (denial of service); they cannot make an HMAC approval count.
- **A writer of the run log** that cannot write the key directory cannot make an event count: it cannot produce a signature, an in-sequence selection, or a trusted key (a creation record it appends names a key id, but a key id counts only when its public key is also in the key directory). A process that can write both is the same-user case above.
- A key id is the full SHA-256 of the public key. It identifies a key; it is not a statement about who holds it.

## What the tests cover

`test/signing/` and `test/cli/keys.test.ts`: a mixed ledger (HMAC then Ed25519 records verify together); tamper (payload, signature, key id swap, scheme swap, a signature moved to another record or another record kind); an unknown key id rejected; downgrade refused after the opt-in, an in-sequence return to HMAC accepted, replayed, unsigned, HMAC-signed and edited selections ignored; the opt-in off by default; public-key-only verification with no sealed key and no HMAC key present; concurrent `keys init` (in-process and across processes) makes one key; no rotation and no adoption; a crash between sealing and publishing repaired only for a recorded key; sealing modes (`acl` for real, `keychain` through a fake runner, an unsupported mode failing closed); `keys` output and every failure free of private material; a test for each signing site. Mutation checks were run by hand (the downgrade rule removed, the key id comparison removed, the HMAC fallback added), each made a named test fail, and each file was restored byte for byte. For the key-unavailable rule (`test/signing/keygone.test.ts`, `test/cli/keys.test.ts`, `test/doctor/signing.test.ts`): both key files or only the public one removed after the selection, a later HMAC approval refused, signing refusing, status text and JSON, doctor `blocked`, `keys init` refused, repair by restoring the key and by `arcfactory clean`, the false block after a return to HMAC, and the forgery cases (a fake naming a never-recorded key, a fake while the key is present, a fake while it is gone, fake `hmac`, replayed and out-of-sequence selections).
