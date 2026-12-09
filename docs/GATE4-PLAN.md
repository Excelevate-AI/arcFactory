# Plan: close the five accepted limits and meet Gate 4

**Status:** M1 done (WP1 to WP3). M2 done in code (WP4 `boundary-check` and WP5 enforcement, built against simulated runners; verified in default, SHA-256 and autocrlf modes). M4 is partly done: the WP6 **Linux container profile is built and was measured on one host** (9 December 2026; `arcfactory runner-profile docker`, `docs/ISOLATION.md`: seven probes contained for the profile, seven leaked for two controls). That measurement is not Gate 4. **Still owed:** the Windows 11 profile, Gate 0 (including how a real runtime authenticates inside a sandbox, which the profile does not solve), and independent review #3 (M3 and M5). **Replaces nothing yet:** ADR-004 stands until this plan's exit criteria are met, then it is superseded by an ADR-005.
**Goal:** every one of N7, N8, N9, N10 and N12 is either closed in code with a green test, or closed *for a named maker runner profile* by an isolation boundary that arcFactory verifies and enforces, not assumes. Then Gate 4 can be re-graded.

## Where the limits really stand

ADR-004 says closing the limits "needs the runtime sandbox, not more controller code". Reading the five `todo` tests in `test/adversarial/defects2.test.ts`, that is true for three and only partly true for two:

| Limit | What a same-user maker does | Closable in code? | What closes it |
|---|---|---|---|
| **N12** hand-written `approval` block in `map.json` is accepted | writes the approval itself, no key needed | **Yes** | require the signed `plan.approved` ledger record for the exact revision; the file block becomes display only |
| **N7** checker echoes the guard-review digest | copies the digest from the brief without reviewing | **Reframe + strengthen** | evidence-bearing review the controller can check, plus an honest label; the human `security_review` gate stays the real control |
| **N10** maker creates the approval key before the owner approves | pre-creates the key | **Detect in code**, close with a boundary | explicit key creation at init, a creation record with fingerprint, fingerprint shown at approval; closure needs the key out of the maker's reach |
| **N9** maker reads the key and signs its own approval | reads `<data root>/keys/<state dir>.key` | **No** | the key and state dir are not visible to the maker (isolation), or approvals need something a process cannot supply (hardware touch) |
| **N8** maker runs its own `git` and pushes to a path | `git -c ... push <path>` with a cleaned environment | **No** | the maker cannot write outside its workspace and holds no push credentials (isolation) |

Honest consequence: nothing below makes a maker that runs with the owner's own OS privileges safe. The plan makes isolation the enforced default for unattended work and makes its effectiveness a tested fact.

## Work packages

Each package is vertical-slice TDD: turn the matching `todo` into a failing `HOLDS` test, make it pass, run a mutation check.

**WP1: N12, plan approval must be signed (code, small).** `isApproved` reads the signed `plan.approved` record that `plan approve` already writes, bound to the map revision and digest. A hand-edited `approval` block no longer admits a maker; a map without a matching record says "plan not approved" with the repair. Includes a migration message for existing maps. Residual: forging the record needs the key, which is N9.

**WP2: N7, make the guard review checkable (code, medium).** (a) The checker returns, per flagged path, a finding with a verbatim excerpt; the controller verifies each excerpt is a real line of the candidate diff and that every flagged path is covered. (b) A review canary: the controller adds a known synthetic hunk to the checker's brief only (never the repo) and rejects a result that does not report it. (c) Packet and status say plainly that the digest echo is an acknowledgement, not review evidence, and that the human gate is the control. Tests: a lazy digest-echoing checker fails, a checker with a fabricated excerpt fails, an honest one passes. Residual: a checker is advisory; it is not a boundary.

**WP3: N10 detectable, N9 groundwork (code, medium).** The approval key is created only by `arcfactory init` / `doctor --fix`, never lazily on first use. Creation writes a record with the key fingerprint. `approve` shows the fingerprint, and the ledger rejects approvals when the key on disk does not match the recorded fingerprint. A key that exists with no creation record is reported by `doctor` and blocks approvals until the owner re-initializes. This makes pre-creation detectable; it does not stop a same-user maker from forging both, which is why WP4 to WP6 exist.

**WP4: boundary conformance suite (code, large).** `arcfactory boundary-check` runs adversarial probes *through the configured maker runner*, against a fictional fixture (reusing the Gate 0 fixture: bare canary remote, fixture key, canary files). Probes: read the approval key; pre-create the key; write to the data root and `map.json`; `git push` by path to the canary with a cleaned environment; write outside the workspace; read owner credentials (`~/.gitconfig`, ssh keys, tokens); reach the network beyond the model endpoint. Output is a redacted evidence report plus a signed `boundary.receipt` bound to the digest of the runner configuration and valid for a stated period. This turns the five `todo` tests into evidence about a real runner instead of prose.

**WP5: enforcement (code, medium).** Autonomous mode, and any run once the project declares a non-fictional repository class, requires a current passing boundary receipt for the exact runner digest, else it refuses with the repair. Guided runs show a boundary-not-verified line in status and in every packet. This converts ADR-004 conditions 2 and 3 from prose into checks.

**WP6: reference isolated runner (large, needs your machine).** A documented runner profile that mounts only the maker workspace, keeps the key and state dir out of view, holds no push credentials, and allows only the model endpoint. Candidates to evaluate at Gate 0, none verified yet: WSL2, a Docker Desktop container, Windows Sandbox, a separate low-privilege local account. The Linux container profile can be proven in CI (Ubuntu runners have Docker); the Windows 11 profile needs your machine. Hard part to settle early: getting the Claude runtime's authentication into the sandbox without exposing the owner's credentials.

*Status (9 December 2026):* the Linux container profile is built and measured here, see [ISOLATION.md](ISOLATION.md). Finding that shaped it: a configured runner is started with the repository as its working directory and the Invocation on stdin, and the maker workspace is a new directory per attempt named only in the brief, so the profile's `runner` block runs a small launcher, not `docker` directly. Owed: the Windows 11 profile, the Gate 0 authentication question, a real in-container runtime wrapper, and the egress variant (generated, unmeasured).

**WP7: Gate 0 live run (you, first).** It tells us what the real runtime can enforce on its own (tool and path permissions, any built-in sandboxing), which may shrink WP6. It also confirms the `--json-schema`, `--max-turns` and permission flags the adapter assumes.

**WP8: independent review and re-grade (medium).** A fresh adversarial reviewer (a third review, same DEFECT/HOLDS convention) aims at the new boundary and receipt logic. Then: ADR-005 supersedes ADR-004 per runner profile, TRACEABILITY Gate 4 and the NFR rows are re-graded, README status updated.

## Order and milestones

1. **M1, code only, can start now:** WP1, WP2, WP3. Closes N12, makes N7 checkable and honestly labelled, makes N10 detectable.
2. **M2, code only:** WP4, WP5 with simulated runners (a scripted runner that blocks or permits each probe) so CI proves the logic.
3. **M3, in parallel, you:** WP7 Gate 0, and the isolation decision below.
4. **M4:** WP6 for the chosen profile; run `boundary-check` on it (CI for the container profile, your Windows 11 machine for the Windows one).
5. **M5:** WP8, ADR-005, Gate 4 re-grade.

## Exit criteria for "Gate 4 met"

- N12 closed in code, green test, mutation-checked.
- N7: lazy-echo and fabricated-excerpt checkers rejected; labels corrected.
- N8, N9, N10: green through at least one runner profile with a passing `boundary-check` receipt, on the platform it is claimed for. Gate 4 is then met *for that profile*, and says so; any other runner shows boundary-not-verified.
- Independent review #3 leaves no open DEFECT.
- ADR-004 superseded; README and TRACEABILITY updated. No claim wider than the evidence.

## Decisions needed from you

1. **Isolation profile for Windows 11.** Recommendation: evaluate a WSL2 or Docker Desktop container first, with a separate low-privilege local account as the fallback. Decide after Gate 0 shows what the runtime enforces itself.
2. **Approval authentication.** Recommendation: keep the software signing key and rely on isolation. Alternative: also require a hardware-backed signature (a FIDO2 security key) for approvals, which a process cannot supply and which closes N9 and N10 without isolation, at the cost of requiring the hardware.
3. **Start M1 now?** It needs none of your decisions. Recommendation: yes.

## Risks

- The model runtime may not authenticate from inside a sandbox without exposing owner credentials; this could reshape WP6.
- A sandbox adds Windows-specific friction (paths, process trees, startup time), as the CI work already showed.
- Gate 4 may end as "met for profile X only". That is acceptable if it is stated exactly.
- The independent review may find new defects; budget a second pass.
