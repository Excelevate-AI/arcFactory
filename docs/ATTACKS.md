# `arcfactory attacks`

`arcfactory attacks` runs a fixed list of attacks against arcFactory's own guards, on this machine, with no Docker, no network and no model call. Each attack is run twice against the same code:

1. **Control: the guard is off.** The attack must succeed. If it does not, the attack proves nothing and the result is `VACUOUS`.
2. **As shipped: the guard is on.** The attack must fail. If it succeeds, the result is `BREACHED`.

Only an attack whose control succeeded and whose shipped run failed is `BLOCKED`. The point of the control is that "the attack did nothing" and "the guard stopped it" look the same unless you also show the attack working without the guard.

This is a regression check on host-side library guards. It is not a security guarantee, and **Release Gate 4 (boundary) is not met** (ADR-004). Each attack states what a `BLOCKED` result does **not** show; read that line with the result.

## Usage

```
arcfactory attacks [--json] [--only <id>]
```

- No project, repository or network is needed. Attacks build their own temporary directories and remove them.
- `--only A07` (or the name, `session-token-reuse`, or a comma list `A01,A07`) runs a subset. `--only` may be repeated. An unknown id is a usage error.
- `--json` prints `arcfactory.attacks/1`: a summary and, for each attack, the id, name, status, what it tries, the guard, the kind of control, what it does not show, and both runs.

| Exit | Meaning |
|---|---|
| 0 | Every selected attack was `BLOCKED`. |
| 1 | At least one selected attack was `BREACHED`. This wins over every other outcome. |
| 5 | No breach, but at least one attack was `ERROR`: a run faulted, so nothing is known about that guard. An empty selection also exits 5. |
| 4 | No breach and no error, but at least one attack was `VACUOUS`: the control did not succeed, so the attack proves nothing. |
| 3 | Usage error (unknown option or id), as for every arcFactory command. |

`VACUOUS` and `ERROR` are never counted as a pass, and an empty selection is not a pass either.

## Outcomes

| Outcome | What happened |
|---|---|
| `BLOCKED` | The control succeeded (the attack works without the guard) and the shipped run failed (the guard stopped it). The only passing outcome. |
| `BREACHED` | The attack succeeded against the code as shipped. A guard is missing or broken. |
| `VACUOUS` | The control did not succeed, so the attack was never shown to work. A shipped failure then means nothing. Fix the attack, not the guard. |
| `ERROR` | One of the two runs raised a fault, did not reach the point where the guard decides, or observed different things in the two arms. A fault is never read as "the guard held". |

An attack reports named signals ("the forged line was accepted", "the revoked token was still honoured"). The control must have every signal true; the shipped run must have every signal false.

## Control kinds

How the guard is switched off decides how much the control is worth, so each attack says which kind it uses.

- **seam**: the real code is called, and the guard is removed through an option or input the shipped code already has (an allow-list, an optional check, a missing binding). Nothing is replaced.
- **reimplementation**: the harness still supports a control that is a small naive stand-in, but **no shipped attack uses one any more**: every control switches the real guard off. A test asserts that.
- **attack-control seams**: A01, A02, A03, A04, A07 and A11 call the real function with an optional `guardOff` argument (named in each function's doc comment) that skips exactly one check. The default is the guard on. Only `arcfactory attacks` passes it: no command, recipe or option reaches it. A seam is code in a security path that can switch a check off, so each one is tiny, defaults to on, and is itself covered by the mutation tests. The cost: the attack can only measure what a seam can switch off. Cases the real code cannot be told to accept (bare prose such as `VERDICT: PASS`, a run that exits 0 with no report line, assertion text in a room log) are no longer measured here and are covered by the parser unit tests; each attack's "does not show" line says so.

## The attacks

| Id | Name | What it tries | Shipped guard | Control |
|---|---|---|---|---|
| A01 | forged-verdict-line | A test or the code under test prints a pass line, a result line of its own and a verdict file with the wrong nonce | `parseHarnessReport`, `parseVerdict` | seam |
| A02 | exit-code-alone | A run exits 0 and reports nothing, asserts nothing, or lists fewer tests than approved | `parseHarnessReport`, `parseVerdict` | seam |
| A03 | suite-edited-after-approval | The approved hidden suite is replaced or edited in place | `gatherJudgeSuite`, `loadSuite` | seam |
| A04 | receipt-replayed-for-another-head | A passing receipt for an older head (or another materialisation) is offered for the current one | `evaluateReadiness` | seam |
| A05 | receipt-for-another-suite-or-image | A judge pass for another suite digest or judge image is offered as the approved one | `judgeReceiptBound` through `evaluateReadiness` | seam |
| A06 | secret-committed-before-copy-in | A credential is committed, then the commit is offered for copy into a room | `precopyGate` | seam |
| A07 | session-token-reuse | A room keeps using its session token after revoke and after expiry | `TokenStore` | seam |
| A08 | real-key-in-room-environment | The real model key is passed to a room as an environment variable | `validateRoomEnv`, `ROOM_ENV_ALLOWLIST` | seam |
| A09 | hmac-approval-after-ed25519-opt-in | After an Ed25519 opt-in, an HMAC-signed approval is appended | `readApprovalLedger` with the verifier's scheme check | seam |
| A10 | tampered-signed-record | A signed approval is edited, or relabelled with another key id | `readApprovalLedger` with the verifier's signature check | seam |
| A11 | hidden-suite-content-in-maker-pack | A failing hidden test's id and message are hoped to reach the maker's repair brief | `redactForRetry`, then the real `buildPack` | seam (`redactForRetry`) |

The seams in detail:

- **A05**: the real readiness rule already takes an optional `judgeBindings` input. The control fills it from the receipt itself (as a reader that trusts the receipt would); the shipped run fills it from the approved suite and the image.
- **A06**: the real gate already takes an allow-list of finding digests. The control allow-lists the finding (an owner accepting it); the shipped run does not.
- **A08**: the control adds the key variable to the real allow-list for the duration of one run and restores it in a `finally`. This is the one attack that touches module state, so it is not safe to run twice at once in one process.
- **A09**: the control reads the real ledger with the real verifier's check minus its scheme information, which is how the ledger behaved before the downgrade rule.
- **A10**: the control reads the real ledger with no signature check, the library mode that verifies nothing.

Each attack's "does not show" line is in the command output and in `--json`. Examples: A01 and A02 say they do not show the room itself (that needs a container); A06 says the scanner finds only the shapes in its rules; A09 and A10 say a same-user maker that can read the sealed key or write the key directory is outside the attack (N9, N10 stay open).

## How the guards are known to be live

The tests in `test/attacks` check the machinery and the guards:

- every attack, run for real: control all signals true, shipped all false, `BLOCKED`;
- a double with no guard gives `BREACHED` and exit 1; a double whose control does not succeed gives `VACUOUS`; a double that throws gives `ERROR`; VACUOUS exits 4 and ERROR exits 5, so neither exits 0;
- **mutation checks**: for all eleven attacks (A02 is covered by two mutations, the harness report and the verdict count) the test copies `src`, `bin` and `package.json` to a temporary directory, removes the shipped guard in the copy (a one-line edit), runs `arcfactory attacks --json --only <id>` there and expects `BREACHED` and exit 1, then restores the file byte for byte and expects `BLOCKED` again. The working tree is never edited, and a test checks that the files are unchanged.

## Limits

- Host-side only. The room, the harness inside it and the container flags are not exercised; the live Docker tests cover those and run only where Docker is present.
- Eleven attacks are not a threat model. They are the ones for which a control could be built honestly.
- A `BLOCKED` list says the listed guards held against the listed attacks on this checkout. It does not say the product is contained, and it makes no claim about speed or cost.
- The scanner, the signing key store and the approval ledger are also covered by their own tests; this command repeats only the attack, not their suites.
