# The judge: hidden tests as a check kind (PR4 workstream G2)

**Status, stated first.** This is code with tests, wired into the controller as one more check kind. It does not change the boundary status: **Gate 4 is not met** ([ADR-004](ADR-004.md)). Everything measured below was measured on one Linux host on 10 December 2026 (Docker 29.9.3, cgroup v1, Node 22.23.5, git 2.43.0). Nothing was measured on Windows 11, and nothing here has made a real model call.

The strict verdict parser, the hidden-test harness, the three-user room and the draft screen are adapted from the author's own MIT project VeriFact (`src/judge`, `src/examiner`; see `NOTICE`). The pieces that tie it to arcFactory (the suite store, the signed approval, the check kind, receipts, readiness, the packet) are new.

## What it is

A project can declare a required check of kind `judge`:

```json
{ "id": "hidden", "kind": "judge", "judge": { "suiteId": "hidden-1" }, "timeoutMs": 60000, "required": true }
```

The check has no command. When it runs, the controller:

1. refuses unless the owner has approved the exact digest of the stored suite (below);
2. asks a `JudgeProvider` for a verdict on exactly the committed candidate head and that suite;
3. records a receipt bound to the candidate head, the suite digest and the judge image id, and holds the provider's answer to those three bindings (an answer for another head, suite or image is refused). The provider itself is trusted host code: a pass is its own statement, and the image id and suite digest it echoes could be made up by a bad provider (independent review #3, L3).

The default provider (`createDockerJudgeProvider`) copies the committed files of the candidate at that one commit, after the pre-copy secret scan that gates every copy into a room, together with the approved suite, into an offline room: `--network=none`, no host mount, no capability, an image that is already present locally and is never pulled (`node:22-alpine` by default; another local image can be injected). The room has three users and a root guard: the harness (uid 10002) owns the assertions, the code under test runs in a worker (uid 10001), and commands the tests run execute as uid 10003. The harness reports its result on a token-bound line; a root guard writes a nonce-bound `verdict.json`; the host parses only that file.

### Verdict rules

- A pass needs exactly one verdict from the harness, at least one assertion that ran, a harness exit of 0 and a well-formed exit list. A forged `VERDICT: PASS` line printed by a test or by the code under test, a missing or duplicated verdict, an early exit, and a non-zero exit with a pass line all end as something other than a pass.
- **An exit code can fail a run and never passes one by itself.** A test that only checks an exec exit code, or only expects empty output, is refused when the suite is added, and the replay control refuses a run that rests on exit codes.
- `could_not_check` is a third state, never a pass and never a silent fail. It carries a fixed-vocabulary reason code (suite not approved, suite changed, secret scan blocked, image unavailable, does not discriminate, and so on). A required judge check that is `fail` or `could_not_check` blocks `ready_for_owner_review`.
- Replay and empty-workspace controls: every passing test is replayed, and when the owner marks the suite a **regression suite**, each test must also fail against an empty workspace. A test that passes there proves nothing about the candidate, and the run ends as `could_not_check` ("suite does not discriminate"). The mark is part of the suite digest and the choice is required, because a suite of properties that hold on an empty tree (for example "the file is not changed") is legitimate and must not be mislabelled.

### The hidden suite and who sees it

The suite is a set of test files, each with a label that is an arcFactory requirement id. It is stored **outside the repository**, in the project's private state directory (`<state>/judge/suites/<suiteId>/`), and its digest is content-addressed (SHA-256 over the manifest, which holds every test's own digest, label and the regression mark).

- `arcfactory judge add <suiteId> --from <file.json> (--regression | --no-regression) [--replace]` reads the tests from a file that must be outside the repository, runs the draft screen (network, process spawn, file-system escape, reading the maker's secrets, weak or exit-code-only assertions), and stores the suite. It prints the digest and says the suite is not approved. A stored suite is write-once unless `--replace`.
- `arcfactory judge list` and `judge show <suiteId>` print digest, labels, counts and approval state. They never print test content.
- `arcfactory judge approve <suiteId> --as "<Name>"` is the owner's approval. It uses the existing signed-approval machinery (the same key, ledger and fail-closed checks as plan and requirements approvals) with a new signed record, `judge.suite.approved`, bound to the project, the suite id and the suite digest. It needs a terminal and a typed `yes`, the name must be a named owner on the project map, and there is **no `--yes-risk` flag and no non-interactive path**: no terminal, no approval. There is no UI or network approval.
- Changing any byte of any test, any label or the regression mark changes the digest and voids the approval. The controller reloads the suite from disk at check time and refuses one whose digest is not the approved one. A receipt for a different head, suite digest or image id is ignored by readiness and the status view, so a pass cannot be carried over to a changed suite.

The maker never receives the suite. Slice packs show a judge check as "hidden tests held by the owner outside the repository; not shown to you and cannot be run by you", the repair brief carries only the requirement ids and one of three coarse categories (`assertion_failed`, `timeout`, `exit_nonzero`), never a test id, file name, source, value or room output, and the recipe is frozen during a run, so an edit of the check to point elsewhere is stopped by the slice scope.

### In the ledger and the packet

- `arcfactory requirements check` and `show` label a requirement that a judge check covers as "judged by approved hidden tests". The label does not change what the ledger marks proven, and a requirement is not described as proven beyond what the tests ran.
- The proof packet gains a "Judge (hidden tests)" section when the slice has a judge check: the requirement ids judged on this candidate, and a "Not checked" list for any judge check that ended `could_not_check` or did not run. Existing packet sections are unchanged and the schema string is unchanged (the field is additive).
- The packet also opens with a top-level **Checked** / **Not checked** pair (after Status, before Boundary). A judge pass or fail is listed under Checked (it ran and answered), by requirement id only. A judge check that ended `could_not_check`, is stale (not bound to the approved suite and image) or did not run is listed under Not checked, never under Checked. The pair covers every part of the packet the same way: blocked, stale or unrun checks, a missing or blocked checker, an unmeasured boundary, an unapproved requirements ledger and unverified sources are all Not checked.
- The floor shows the judge verdict per slice (`passed`, `failed`, `could not check (not a pass)`, `stale`, `not run yet`) with requirement ids and a fixed reason code only; see `docs/FLOOR.md`.

## Tests and what they measured

| What | Where |
|---|---|
| Verdict parser (ported cases, forged pass line, early exit, extra verdict lines, non-zero exit with a pass line, exit code alone never passes), retry redaction | `test/judge/verdict.test.ts` |
| Harness runtime with real processes (skipped on Windows) | `test/judge/harness-runtime.test.ts` |
| Room orchestration against a fake driver that runs the real guard, harness and worker: controls, regression, non-discrimination, exit-code reliance, debugger | `test/judge/room.test.ts` |
| Draft screen and weak-assertion refusal | `test/judge/drafts.test.ts` |
| Suite model, content-addressed digest, private store, tamper detection, approval evidence states | `test/judge/suite.test.ts` |
| Policy validation of the `judge` check | `test/judge/policy.test.ts` |
| Controller with a fake `JudgeProvider` through to the readiness label, receipt binding (head, suite digest, image id, unbound receipts ignored), packet and ledger content | `test/judge/controller.test.ts` |
| The maker cannot see the suite: workspace, brief, pack, lens and packet never contain suite content; a recipe edit is stopped | `test/judge/guard.test.ts` |
| `judge add\|list\|show\|approve`: source inside the repository refused, no approval without a terminal, `--yes-risk` is a usage error, non-owner refused, one signed record bound to the digest, a changed suite voids it, a forged record is reported and ignored | `test/judge/cli.test.ts` |
| The container driver's streaming exec used by the harness pipes | `test/rooms/container-driver.test.ts` |
| Real Docker: correct candidate passes, wrong one fails naming only requirement ids, non-discriminating regression suite is `could_not_check`, wrong approved digest refused, missing image is `could_not_check` and is never pulled, nothing left behind | `test/judge/docker.live.test.ts` |

The live test needs a reachable daemon and `node:22-alpine` (or `ARCFACTORY_TEST_ROOM_IMAGE`) already present; it never pulls. Without them, or on Windows, it is skipped with the reason stated. Every container and network it makes carries a unique label that is swept afterwards and checked empty.

## Not covered

- Kernel and container escape, trust in the Docker daemon (anyone who can run `docker` has root), and image provenance. The image is identified by its local id; whether that image is a good one is not checked.
- Windows 11, Docker Desktop and macOS: not run. The live room test and the harness tests are skipped on Windows.
- Any real model. The maker and checker roles are not part of the judge; nothing here has called one.
- A maker running as the same OS user as the owner can read the private state directory (ADR-004, N9, N10). Keeping the suite out of the repository and out of every pack keeps it from the maker's brief and workspace; it is not a sandbox against a same-user process.
- VeriFact's LLM examiner room (a model drafting the tests) is not ported. Suites are written by the owner.
- VeriFact's visible checks are not ported.
- The candidate is copied from raw committed blobs, not `git archive`, so `export-ignore` attributes do not hide files from the judge (the secret scan and the committed tree are the source of truth).
- The empty-workspace control is only applied to suites marked as regression suites.
- `arcfactory status` checks the suite digest of a judge pass; the image id is checked by the controller at run time.
- Whether the hidden tests are good tests. Approval records that the owner approved these exact tests and labels. A judge pass is evidence for the requirements the tests exercise and nothing beyond that.
- No timing, speed, quality or cost claim is made, and Gate 4 is not claimed.
