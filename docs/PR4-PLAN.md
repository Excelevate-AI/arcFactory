# PR4 plan: fold VeriFact's judge and rooms into arcFactory

**Status: plan, 10 December 2026.** Decision (owner, 10 December 2026): VeriFact is implemented inside this code base, not kept as a separate product the factory calls. Nothing here claims Gate 4. Gate 0 on a real model and Windows 11 verification remain owed.

## Why

arcFactory is the factory: slices, plan approval, a requirements ledger, owner-set checks with receipts, a repair loop, resume, adoption on any repository, a live read-only floor. Its open gap is the boundary (ADR-004, N8 and N9): a maker runs with the owner's own operating-system privileges, and the container profile built in PR3 has no credential, no network and was measured on Linux only.

VeriFact (same author, MIT) is the other half. It has rooms with no host mounts, a host credential-injecting proxy (the maker gets a short-lived session token, never the key), an egress gate, an offline judge split across three users, hidden tests the maker never sees, an Ed25519 signer with a sealed key, a secret scanner, a deterministic risk screen, and a harness of attacks that each run once with their guard removed and once as shipped. It was built and measured on Windows 11 with Docker Desktop.

## What we ran (10 December 2026)

Run from a clone of VeriFact at its head, on Linux, Docker 29.9.3, Node 22.23.5, key mode `acl`. VeriFact does not support Linux; these are extra data points, not a replication of its Windows 11 results.

| Check | Result here | VeriFact's own claim (Windows 11) |
|---|---|---|
| `npm ci`, build, typecheck, lint | clean | clean |
| Unit tests | 1,605 passed, 212 skipped, 0 failed | 1,616 passed, 201 skipped |
| `vf prove` | 4 of 7: pass on builder isolation, judge zero network, SSH and skills off, room cycle. Fail on blocked sites in the builder, key absent while the proxy call works, prepared deps in the offline judge. All three failures need outbound network from a container through this sandbox's own proxy | 7 of 7 |
| `vf attacks` | 5 blocked, 3 vacuous, 3 errors, **0 breached**; exit 1 | 11 of 11 blocked |
| `vf doctor` | fails on platform and on key mode until `VERIFACT_KEY_MODE=acl` | ready |

Read it plainly: nothing was breached, and the harness refused to count the attacks that did not work without their guard (vacuous) or that faulted. That is the design working. It also shows the live tests are tied to Docker Desktop on Windows. Not run: `journey`, `evals`, anything with a real model (VeriFact has never made a real model call either).

## What maps where

| VeriFact | arcFactory |
|---|---|
| Builder room | the isolated maker runner (the Windows 11 profile Gate 4 is waiting for), measured by `boundary-check` |
| Host credential proxy, session tokens, spend cap | answers the open Gate 0 question: how a real runtime authenticates inside a sandbox without the owner's credentials |
| Hidden tests with requirement labels, human-approved | a new check kind `judge`; a requirement label is an arcFactory requirement id, so the ledger can say "judged by approved hidden tests" |
| `pass` / `fail` / `could_not_check` | already our vocabulary; adopt the rule that an unfinished or faulted run is never evidence |
| Ed25519 signer, sealed key | additive signing mode for approvals and receipts; HMAC stays until migrated |
| Secret scan before copy-in, Low/Normal/High risk screen | admission checks for a room run; risk feeds guard-path suggestions |
| Attacks with guard-off controls, VACUOUS rule | `arcfactory attacks`, and the method adopted for our own boundary tests |
| One-page proof, "Checked" and "Not checked" | the proof packet and the floor page |

## What is not ported

VeriFact's own build-process records (`.factory/`: agent roles, retros, trace log, handoff), any evidence path outside the repository, and anything that names a person or a private location. Ideas from them (rolling handoff, promoted lessons) can inform our docs in our words.

## Conventions for the port

Our rules apply: Node >= 22.18 running TypeScript directly, erasable syntax only, explicit `.ts` imports, zero runtime dependencies, `node:test` (not vitest), Windows-safe, SHA-256 repos. Tests that need Docker skip with a stated reason when it is absent, and on win32 CI. VeriFact's code is MIT; ported files keep a one-line provenance comment and NOTICE says so. Every claim is bounded to what was measured, on which host.

## Workstreams

- **G1, rooms and proxy.** `RoomDriver` (create, copyIn, run, copyOut, destroy), the hardened container driver, the egress gate, the credential proxy with session tokens, address guard and spend cap, tar and exec helpers. Library only. Done when: unit tests for flags and refusals, a fake-docker driver test, proxy tests against a local stand-in, and a live Docker integration test (skips without Docker) pass in all three modes.
- **G1b, signing, scan, risk (parallel with G1).** Canonical JSON, an Ed25519 signer with key sealing (dpapi, keychain, acl modes), the secret scanner, the risk classifier. Library only. Done when: tamper, sealing-mode and fail-closed tests pass, and the scanner and classifier keep VeriFact's cases as ours.
- **G2, the judge as a check kind.** Examiner draft screen, hidden-test store (outside the repository), the judge room and harness (three users, root guard), the strict verdict parser, replay and empty-workspace controls, `judge` check kind with a receipt bound to the candidate, requirement-id mapping, `could_not_check` handling. Done when: the VeriFact judge cases pass as ours, a forged "VERDICT: PASS" and an early exit never pass, and the controller treats the judge like any other required check.
- **G3, rooms as the isolated maker runner.** Builder room as a runner profile with the proxy, the runner-profile generator extended, `boundary-check` run against it, and a doctor line. Done when: `boundary-check` is measured on it on a host with Docker; no claim beyond that host.
- **G4, signing integration.** Approvals and receipts verified with the Ed25519 public key; HMAC records still verify; migration message; N9/N10 text updated only for what is measured.
- **G5, attacks, proof, floor.** `arcfactory attacks` with guard-off controls and the VACUOUS rule, the Checked / Not checked layout in the packet, the judge verdict on the floor.

## Order and exit

G1 and G1b in parallel, then G2, G3, G4, G5. Each is verified independently (tsc, the suite in default, SHA-256 and CRLF modes, the demo) before it is committed. A real-model run and the Windows 11 measurement are the owner's, as in `docs/GATE4-PLAN.md`. The fold-in is done when each "done when" holds, CI is green, TRACEABILITY and the README say exactly what is and is not proved, and Gate 4 is still stated as not met unless ADR-005 says otherwise.
