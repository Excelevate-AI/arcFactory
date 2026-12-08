# arcFactory V1 traceability and adversarial review (final refresh)

Written by an independent reviewer who did not build the system. Nothing under `src/` and no pre-existing test was changed by the review. All added tests live in `test/adversarial/`. This refresh re-graded every row against the code at `465cf83` (second-pass fixes landed).

**Later update (implementer, not the independent reviewer).** After that review, the build closed the gaps the rows named: a release decision sheet, `plan promote-spike`, an admission test, a CI binding in the recipe, crash safety for `plan approve`, `arcfactory clean`, a demo gate path, an offline demo test, and SHA-256 repository support. The rows marked `(updated)` below were re-graded by the person who built the fixes, not by a reviewer who did not. For each `covered` claim in this update, the code was temporarily broken and the named test confirmed to fail, then the code was restored. Gate 0, real Windows, human readback and the five documented limits (N7, N8, N9, N10, N12, still five failing `todo` tests) remain open and are untouched.

## What this repository proves, and what it cannot

Proven here, on Linux, by real processes, real temporary git repositories and a real private state directory: the controller loop (admission, freeze, isolated worktree, candidate capture, a pristine export of the committed head, owner-configured checks run on that export, checker gate, readiness, staged packet, gated export), the approval binding rules, the HMAC approval ledger, crash recovery at the boundaries listed under AF-024, and the CLI surface. The role runner (arcStack / Claude Code) is the only fake. It is `scriptedRunner`, which labels itself simulated, or a stand-in child process. The CI provider is a stub.

SHA-256 repositories (updated): commit ids are validated by one function (`isCommitId`, exactly 40 or 64 lowercase hex), and `test/workspace/sha256.test.ts`, `test/sha256/e2e.test.ts` and `test/domain/commit-id.test.ts` run real `git init --object-format=sha256` repositories through candidate capture, materialization, a full run, resume and the CLI. The whole suite also passes with `GIT_DEFAULT_HASH=sha256`. Real git 2.43 `git stash` does not work in a SHA-256 repository, so one fingerprint test builds its stash by hand there.

Not proven, and not provable here: any behaviour of the real Claude Code and arcStack (Gate 0), real native Windows 11 (NFR-01, NFR-06 screen reader; `windows-latest` CI passes, but it is not Windows 11 and skips 23 symlink, executable-bit and POSIX-only tests), timed human readback (NFR-05, NFR-09, Gate 5), and public release approval (Gate 6). Case-colliding paths, Windows-reserved names (`CON`, `NUL`), NTFS alternate streams (`a:b`) and trailing dots or spaces in a committed path could not be exercised on a case-sensitive Linux filesystem. By reading `cleanSegments` and `materializeHead`, none of them is checked. That is a gap to test on Windows or macOS, not a finding. The demo is a labelled simulation, as DEMO-VS-V1-GAP.md already says.

Design limits that hold today and that no test can wish away. `docs/DESIGN.md`, "Known limits of this layer", records the same five. Each assumes a process running as the same OS user as the owner. None of the layers is containment; that needs the runtime sandbox (ADR-001, Gate 0), an isolated runner and storage the maker cannot reach.

- There is no sandbox. A maker is an OS process with the owner's privileges. The worktree is a sibling of the private state dir and the base repo is derivable from `git rev-parse --git-common-dir`.
- The HMAC proves the signer had the key. It does not prove who was at the keyboard. It now covers the whole recorded event payload (the waiting id, target and head, not only the approval object), stops a process that can only append to the log, and stops replay across runs, heads, targets and expiry. It does not stop a same-user process that can read or pre-create the key (N9, N10).
- The staged packet is exported only if its digest matches the `packet.generated` event in the log. A process that can also rewrite the private log defeats that. This is the same trust-domain limit as N9 and N10.
- The `pre-push` hook, `protocol.allow` and `GIT_ALLOW_PROTOCOL` live in config and environment the maker controls (N8).
- Checker independence is a context id reported by the runner. For a guard-flagged candidate the checker must now quote real lines of each flagged path's diff and report a per-run review canary (N7, reframed); the digest echo is only an acknowledgement. This shows the checker read its brief. It does not show the change was understood, and a same-user maker can read the brief.
- Plan approval is the signed `plan.approved` record for the exact revision and content digest; the `approval` block in `map.json` is display only (N12, closed). Forging a record needs the signing key (N9).
- `--as <name>` is an assertion. The approver check is token based and refuses agent-like names. It cannot know a name is a person.
- Only approvals are signed. Labels, receipts and other events are trusted as written. The log detects reordering (a sequence error, exit 1) but not truncation at the tail.

## Result of the adversarial run

| Suite | Tests | Result |
|---|---|---|
| Whole `npm test` | 1014 | 1009 pass, 0 fail, 5 reported as `todo`. `npm run typecheck` is clean. |
| Everything outside `test/adversarial/` | 870 | pass |
| `test/adversarial/holds-*.test.ts` and `holds2.test.ts` | 92 `HOLDS:` tests (69 first pass, 23 second pass) | pass |
| `test/adversarial/defects.test.ts` | 34 first-pass `DEFECT:` tests | ordinary tests, all pass (D1 to D20 fixed) |
| `test/adversarial/defects2.test.ts` | 18 second-pass `DEFECT:` tests | 16 are now ordinary tests and pass (N7 reframed, N10 detection, N12 fixed). 2 are marked `{ todo }` and fail today (documented limits N8 and N9). |

Mutation spot-check (done on a scratch copy, not in the repository): removing the head-mismatch check, the checker-independence check, the non-human approver check or the scope check each fails the HOLDS tests (4, 1, 3 and 2 tests respectively). The pre-existing suites also catch each, but with 1, 1, 4 and 1 tests.

Behaviours worth knowing that are not defects (pinned by `holds2`):

- If the maker worktree moves after a gate approval, `resumeRun` discards it and re-makes the slice. A ready label still names only the approved head. The resume also records a failing receipt for the moved head, so the receipts list is not all for one head.
- A log cut back to an earlier point shows that earlier state. It never shows a ready claim, and `packet export` then says "no staged proof packet yet". `resume` reports `already_finished`.

## Defects fixed in the first pass

All 34 first-pass tests now run as ordinary tests, and they pass. Titles are in `test/adversarial/defects.test.ts`.

| ID | Was | Proving test (title prefix) | Other tests added by the fix |
|---|---|---|---|
| D1a | A git-ignored file made the check pass on the worktree | `DEFECT: a git-ignored file makes the check pass in the worktree` | `test/controller/pristine.test.ts`, `test/workspace/materialize.test.ts` |
| D1b | A clean filter in the worktree config made committed content differ from the checked tree | `DEFECT: a git clean filter set in the worktree config` | same |
| D11 | A checker could rewrite the base repo | `DEFECT: a checker can rewrite the base repository` | `test/controller/checker.test.ts` |
| D18 | A symlink to outside the repo was ready | `DEFECT: a candidate containing a symlink that points outside the repository` | `test/workspace/symlink.test.ts`. A two-link chain is refused too (N1, fixed). |
| D2 | A maker could append an approval to the log | `DEFECT: a maker can append a well-formed approval to the private run log` | `test/policy/ledger.test.ts`, `test/store/approval-key.test.ts`. Residual: N9, N10 (documented limits). N11 fixed. |
| D3 | A `security_review` gate could not be closed from the CLI | `DEFECT: an open security_review gate can never be closed through the CLI` | `test/cli/gate-resume.test.ts` |
| D19 | `resumeRun` could not take approvals | `DEFECT: after a crash, resumeRun cannot be given the human approval` | `test/recovery/gate-resume.test.ts` |
| D4 | Guided mode produced no evidence | `DEFECT: in guided mode a configured export destination stops the run` | `test/controller/modes.test.ts` (edited, see audit) |
| D5 | A rewritten check script was not flagged | `DEFECT: a candidate that rewrites the check's own script` | `test/checks/guard.test.ts` |
| D6 | An edit to the approved plan was not flagged | `DEFECT: a candidate that edits the approved plan file` | same |
| D7 | The checker was not told about guard flags | `DEFECT: the checker is not told that the guard flagged weakened tests` | `test/controller/guard-review.test.ts`. Residual: N7 (documented limit). |
| D8 | A CI call that never answered hung the run | `DEFECT: a CI provider call that never answers hangs the run forever` | `test/checks/run.test.ts` |
| D9 | An over-deadline role process was left running | `DEFECT: a role process that exceeds the slice wall clock` | `test/bridge/exec-runner.test.ts`, `test/controller/cancel.test.ts` |
| D10 | A push by path or URL was not detected | `DEFECT: a maker git push to a repository given by path` | `test/controller/push-by-path.test.ts`, `test/recovery/snapshot.test.ts`. Residual: N8 (documented limit). |
| D12 | An exact-match word list let agent names pass as humans | `DEFECT: "<name>" is accepted as a named human approver` (7 names) | `test/policy/approval.test.ts`, `test/policy/decide.test.ts` |
| D13 | Six secret shapes passed the redactor | `DEFECT: the packet redactor lets a <shape> through` (6) | `test/packet/redact.test.ts`, `test/packet/privacy.test.ts`. N14 to N17 also fixed. |
| D14 | `run` printed runner text unredacted | `DEFECT: arcfactory run prints a maker's blockedReason verbatim` | `test/cli/surfaces.test.ts` |
| D14b | A newline forged a "Ready" line in `run` | `DEFECT: a runner-controlled newline in a blockedReason forges` | `test/packet/sanitize.test.ts`. N18 also fixed. |
| D14c | A file name with a newline injected a READY line into a packet | `DEFECT: a maker-chosen file name containing a newline injects` | same |
| D20 | A symlinked export destination wrote outside the repo | `DEFECT: when the approved export destination is itself a symlink` | `test/packet/export.test.ts` |
| D15 | Status kept a stale export waiting item | `DEFECT: after the packet is exported to a sub-directory` | `test/cli/approve.test.ts` |
| D16 | The exported packet still listed the export as pending | `DEFECT: the exported proof packet still says it is waiting` | `test/packet/export.test.ts` |
| D17 | `plan approve` reported failure after the approval was in force | `DEFECT: plan approve reports failure when map.md cannot be written` | `test/plan/persist.test.ts`, `test/cli/plan.test.ts` |

## Second-pass findings (N1 to N18): 13 fixed, 5 documented limits

Each has a test in `test/adversarial/defects2.test.ts`. IDs are for this document only. A fixed finding's test now runs as an ordinary test and passes. A documented limit keeps `{ todo: <why> }`, fails today and is described in `docs/DESIGN.md` under "Known limits of this layer".

### Fixed (13)

| ID | Severity | Was | Proving test (title prefix in `defects2.test.ts`) | Tests added by the fix |
|---|---|---|---|---|
| N1 | HIGH | A two-link symlink chain resolved above the repo and was ready | `DEFECT: a chain of two in-repo symlinks that lexically stays inside` | `test/workspace/symlink.test.ts` |
| N2 | MEDIUM | A submodule gitlink to an arbitrary commit was ready (never present for checks) | `DEFECT: a candidate that adds a submodule (gitlink)` | `test/workspace/materialize.test.ts` |
| N3 | MEDIUM | Skips in Go, pytest and JUnit files were unguarded | `DEFECT: skip calls in Go, Python and JUnit test files` | `test/checks/guard.test.ts` |
| N4 | MEDIUM | Removed `assert_eq!`, testify and `t.Errorf` assertions were not reported | `DEFECT: deleting assertions written as assert_eq!` | same |
| N5 | LOW | Lowered `branches`, `fail_under`, `--cov-fail-under` not reported | `DEFECT: lowering a coverage gate written as` | same |
| N6 | MEDIUM | pytest.ini, tox.ini, setup.cfg, pyproject.toml, .coveragerc, Makefile, karma.conf.js were not guard paths | `DEFECT: edits to pytest.ini, tox.ini, setup.cfg` | same |
| N11 | MEDIUM | The MAC did not cover `data.id`, so a signed approval could settle another item | `DEFECT: a signed approval copied onto another waiting item` | `test/policy/ledger.test.ts` "N11: the signature covers the whole event payload", `test/store/approval-key.test.ts` |
| N13 | HIGH | A re-sealed staged packet was exported as ready | `DEFECT: a staged packet edited to say READY` | `test/packet/seal.test.ts` |
| N14 | MEDIUM | A password in double-encoded JSON survived | `DEFECT: a password inside JSON that is itself inside a JSON string` | `test/packet/redact.test.ts` |
| N15 | MEDIUM | A passphrase with spaces was masked only to the first space | `DEFECT: a passphrase with spaces` | same |
| N16 | LOW | A token wrapped across two lines was not recognised | `DEFECT: a GitHub token wrapped across two lines` | same |
| N17 | MEDIUM | DB_PASS, PASS, AUTH_COOKIE and `Authorization: Token` were printed | `DEFECT: credentials under common names the keyword list lacks` | same |
| N18 | LOW | `sanitize` left zero-width, word-joiner and tag characters | `DEFECT: sanitize leaves zero-width, word-joiner and tag characters` | `test/packet/sanitize.test.ts` |

### Documented limits (5), still `todo` and failing

| ID | Severity | Limit | Why it stays | Test (title prefix) |
|---|---|---|---|---|
| N9 | HIGH | A maker that reads the approval key signs its own export approval and `packet export` writes the packet. | The key is a file the same OS user can read, at a path derivable from the brief. Needs key custody outside the maker's reach (keystore, separate user, other machine, signed commits). | `DEFECT: a maker that reads the approval key file signs` |
| N10 | HIGH | A maker that creates the key first controls later signatures, and the owner is never told. | **Detectable (WP3).** The key is created only by `arcfactory init` with a fingerprint record; a key without a matching record is not honoured, `init` refuses to adopt it, `doctor` and `status` say so, `--rotate-key` recovers. A same-user maker could still forge key and record; that needs the runner boundary. | `HOLDS (detection only): ... pre-creates the approval key` |
| N8 | MEDIUM | A maker with a cleaned environment and its own `git` pushes to a bare repository and the run is ready. | The `pre-push` hook, `protocol.allow` and `GIT_ALLOW_PROTOCOL` are config and env the maker controls, and a push by path leaves no local trace. Needs a sandbox without network or filesystem reach outside the worktree. | `DEFECT: a maker that runs its own git with a cleaned environment` |
| N7 | LOW | A checker echoes the guard-review digest and reports nothing, and a skipped test becomes ready. | **Reframed and strengthened (WP2).** The checker must quote real lines of each flagged path's diff and report a per-run canary shown only in its brief; the digest is an acknowledgement. Residual: a checker is advisory, a same-user maker can read the brief, the human gate is the control. | `HOLDS (N7, reframed)` |
| N12 | LOW | A hand-written `approval` block in `map.json` launches a Product maker. | **Closed (WP1).** Admission needs the signed `plan.approved` record for the exact revision and content digest. Residual: forging a record needs the key (N9). | `HOLDS: a hand-written approval block in map.json does not launch a Product maker`, `test/cli/plan-gate.test.ts` |

After the first Gate 4 milestone (`docs/GATE4-PLAN.md` M1): N12 is closed, N7 is reframed and checkable, N10 is detectable. Two remain open and are HIGH or equivalent: N9 (the approval key is readable by a same-user maker) and N8 (a maker's own git can push by path). Closing N9, N8 and finishing N10 needs containment that V1 does not have; the plan is a verified isolated maker runner.

WP4 and WP5 (`docs/GATE4-PLAN.md`) added what is checkable without that containment: `arcfactory boundary-check` measures a configured runner against seven probes and records a signed receipt bound to the runner digest (`test/boundary/*.test.ts`), and a current passing receipt is now a precondition of every autonomous run and of every guided run on a repository declared `internal`, `client` or `public`, enforced in the CLI (`run`, `resume`) and again in controller admission (`test/boundary/enforce*.test.ts`, mutation-checked). Status, doctor, the run confirmation and every proof packet state the boundary, verified or not. What they do not do: they are not a boundary. A same-user maker can still sign a receipt (N9), a runner can behave differently when it is not measured, N8, N9 and N10 remain `todo` or detect-only, and Gate 4 is NOT met.

Attacks on the fixes that held (the `HOLDS:` tests in `test/adversarial/holds2.test.ts`):

- Pristine export: committed bytes written raw, so `.gitattributes` `export-ignore` and `eol=crlf` have no effect on content. Mode 100755, an in-tree symlink and `.gitmodules` as a normal file are preserved. A gitlink is an empty directory. A later edit or a mode-only change is detected by `verifyMaterialized`. Absolute, `..`, drive-letter and UNC link targets are blocked. A file under a committed symlink is refused. A path too long for the filesystem blocks the candidate and leaves no registered worktree.
- Ordering: a worktree commit made after the export never makes a different head ready. A checker that edits the pristine directory invalidates the candidate.
- Gate resume: a worktree edited after approval cannot make a different head ready. Approvals for a head one hex digit off, another run, an expired time or a non-human approver leave the gate open. A re-made candidate that differs does not inherit the approval.
- Approval ledger: any changed field or a malformed, missing, truncated or case-changed MAC is discarded. Replay into another run, head, plan revision or after expiry fails. A swapped, malformed or deleted key reads old approvals as unsigned. A malformed key is reported and never silently replaced. Eight racing processes end with one key and equal MACs. An unsigned `approval.granted` appended by a maker is reported once and nothing is exported.
- Log: a reordered log fails status and export with a sequence error. A truncated log never shows a ready claim. Forged `slice.label` events never produce a ready claim.
- Guard-review: no, wrong, wrong-kind, uppercase or prefix digests leave a flagged candidate not ready. A maker cannot supply the acknowledgement.
- Push: `--no-verify` alone and `-c protocol.file.allow=always` alone both fail to reach a bare repo, and the second blocks the run. A real exec maker that keeps the environment it was given cannot push, whatever `-c` it adds.
- Sanitizer and redactor: every line-breaking and bidi control becomes a visible escape. Newline-split values, JSON values, URL userinfo, bearer headers, multiple secrets on one line and PEM bodies are masked. Redaction is idempotent and leaves digests and plain words alone.

## Audit of tests edited by the fix agents

Read from `git diff HEAD~6` for each file. Verdict: every edit is a legitimate change for a changed requirement. None hides a regression.

| File | Edit | Verdict |
|---|---|---|
| `test/controller/cancel.test.ts` | Two message texts changed because the runner now receives an abort signal. The timing now anchors the abort 300 ms after `snapshot.created` and asserts under 1100 ms. | Legitimate. The timing is slightly tighter than before. |
| `test/controller/handoff.test.ts` | The plan tamper moved from the checker to a `checker.result` boundary hook. | Legitimate, because a checker that tampers is now blocked (D11). It still asserts STALE. |
| `test/controller/modes.test.ts` | The guided test now expects label `ready_for_owner_review`, a pass receipt and one checker call while the run is `gate_open` with the draft PR waiting. | Legitimate, a changed requirement (D4). |
| `test/controller/checks.test.ts` | The cwd now ends with `run-1-1-head` and `materializedHead` is asserted. | A strengthening. |
| `test/controller/checker.test.ts` | The exact event-order slice includes the `effect.intended/confirmed` pairs. It also adds the D11 test. | Legitimate. Brittle, because it is fitted to the event sequence. |
| `test/status/robustness.test.ts` | Control characters now render as visible `\x1b..\r\n..` escapes where they used to render as spaces. Signature and export tests were added. | Legitimate and stronger. Without `signatureCheck` the status library still trusts the log. That is the library default and is covered by the CLI path. |
| `test/demo/scenario.test.ts` | The regex `[REDACTED]` became `[REDACTED(?::[a-z-]+)?]`. | Legitimate. It tolerates a kind suffix and is still an assertion. |
| `test/cli/demo.test.ts` | The obsolete skipped placeholder was replaced by a `demo --help` test. | Legitimate. It removes the one skip. |
| `test/cli/approve.test.ts`, `test/adversarial/holds2.test.ts` (late edits) | The expected MAC shape changed from 64 hex digits to `v2:` plus 64 hex digits, because the MAC now covers the whole payload and is versioned. | Legitimate. Still a format assertion, and the tamper tests are unchanged. |

Caveats to keep: the event-order slice in `checker.test.ts` and the literal ids in `test/cli/*` (`t-decision-1`, `t-run-1`) are fitted to implementation details and will break on harmless refactors.

## Test-quality notes carried forward

- `test/demo/run.test.ts` drives `runDemo` with a canned scenario the test writes. It tests the printing wrapper only. The real scenario is in `test/demo/scenario.test.ts`.
- `test/packet/privacy.test.ts` plus `fixtures.ts` pass by construction (fixtures are the shapes the rules already handle). They said nothing about N14 to N17 until the fix added shape tests to `test/packet/redact.test.ts`.
- `test/doctor/windows.test.ts` proves branch logic with `platform: 'win32'` on Linux, not Windows.
- Exact-wording and literal-id assertions in `test/cli/*` are spec-derived for the NFR-08 error shape but fitted to wording.
- Where the suite is good: `test/readiness/*`, `test/policy/*`, `test/store/*`, `test/bridge/*`, `test/checks/run.test.ts`, `test/recovery/faults.test.ts`, `test/plan/*`, and the new `test/workspace/materialize.test.ts`, `test/policy/ledger.test.ts`, `test/store/approval-key.test.ts`. They assert through public functions, use real git and processes, and fail when the behaviour is removed.

## Requirement traceability

Status key: `covered` means a named test fails if the behaviour is removed. `partial` says exactly what is missing. `not covered`. `not verifiable here`. HOLDS tests are in `test/adversarial/`: candidate = `holds-candidate`, roles = `holds-roles-evidence`, cli = `holds-cli`, rec = `holds-recovery-state`, h2 = `holds2`.

### Functional requirements

| ID | Status | Evidence, or what is missing |
|---|---|---|
| AF-001 | partial | `test/doctor/{runtime,project,repairs,report,default-probes}.test.ts`, `test/cli/doctor.test.ts`. Missing: probes run against stand-ins, never the real tools (Gate 0). Windows branches are simulated. |
| AF-002 | covered (updated) | `test/project/init.test.ts` "AF-002: an /arcstack:setup repo keeps AGENTS.md...", `test/project/setup.test.ts`, `test/cli/setup-admission.test.ts` ("AF-002: after Factory admission and a full run, the /arcstack:setup AGENTS.md, docs/arcstack/* and docs/adr/* bytes are identical"; "a maker that edits AGENTS.md or an ADR is outside its scope"). Broken on purpose (admission appends to `AGENTS.md`): both new tests fail. The setup files are fixtures shaped like the recipe's output; the real `/arcstack:setup` has never run (Gate 0). |
| AF-003 | partial | `test/bridge/*`, `test/adapters/claude-code/*` (simulated `claude`), `test/controller/{maker,push-by-path}.test.ts`; candidate and roles HOLDS; h2 push probes (`--no-verify` alone, `-c protocol.file.allow` alone, an exec maker with its given env). Missing: a maker that cleans its env and passes `-c` overrides can push (N8, documented limit); the real arcStack skill is never invoked; the Gate 0 run is pending (`docs/GATE0.md`). |
| AF-004 | covered | `test/plan/brief.test.ts`, `test/cli/start.test.ts`, `test/controller/admission.test.ts`. The planner is simulated. |
| AF-005 | covered | `test/plan/brief.test.ts`, `test/policy/untrusted.test.ts`, `test/controller/admission.test.ts`, `test/cli/start.test.ts`; cli HOLDS injection. |
| AF-006 | covered | `test/policy/risk.test.ts`, `test/controller/admission.test.ts`, `test/cli/start.test.ts`; HOLDS injection raises size and blocks admission with no maker call. |
| AF-007 | covered | `test/plan/validate.test.ts`, `test/plan/order.test.ts`. |
| AF-008 | covered | `test/plan/revise.test.ts`, `test/cli/plan.test.ts`, `test/readiness/gates.test.ts`; HOLDS approvals bound to `planRevision`. |
| AF-009 | partial | `test/plan/approve.test.ts`, `test/plan/persist.test.ts` (D17), `test/controller/admission.test.ts`, `test/cli/run.test.ts`: no maker before an approved Product plan, through the CLI. Missing: the gate reads `map.approval` from the repo file, so a hand-written block launches a maker (N12, documented limit). |
| AF-010 | covered (updated) | `test/plan/spike.test.ts` (library) and `test/cli/plan.test.ts` "AF-010: plan promote-spike writes the new map UNAPPROVED, keeps the spike evidence, and says a new approval is required", "refuses a proposal that is still a spike, has no base, no acceptance checks or reuses the spike path", "refuses evidence that is not in the repository, a revision that does not move forward, and unreadable input", and the usage-error test. Broken on purpose (revision check removed): the plan tests fail. |
| AF-011 | covered | `test/controller/admission.test.ts` (freeze digest, a mutated frozen input blocks the slice). |
| AF-012 | covered | `test/controller/admission.test.ts`, `test/store/lock.test.ts`; HOLDS two controllers, racing CLI commands; h2 eight processes racing the key creation. |
| AF-013 | partial | `test/workspace/{create,maker-safe,verify,materialize,symlink,sha256}.test.ts` (updated: SHA-256 repositories work, 64-hex ids; 41, 63 and 65 hex ids are refused), `test/controller/{maker,pristine}.test.ts`; candidate HOLDS (base edit, ref move, tag, remote, `.arcstack` log); h2 pristine export probes. Fixed: D1a, D1b, D11, D18, N1 (symlink chains), N2 (gitlinks). Missing: no sandbox, so a same-user maker can read or pre-create the approval key (N9, N10, documented limits). |
| AF-014 | partial | HOLDS: checker brief carries no maker context; a checker edit or commit invalidates the candidate; the maker invocation never carries more authority than the slice; h2 checker writing into the pristine dir. Missing: the checker's guard-review acknowledgement can be echoed (N7), and a same-user maker can sign approvals (N9, N10). |
| AF-015 | covered | `test/workspace/{capture,materialize,symlink}.test.ts`, `test/recovery/candidate.test.ts`, `test/readiness/evaluate.test.ts`, `test/controller/pristine.test.ts`; HOLDS head, fabricated, amended and reset cases (mutation-checked); h2 a later worktree commit never marked ready, `verifyMaterialized` detects a content or mode edit. Fixed: D1a, D1b, N2 (a changed gitlink is refused). Not testable here: case-colliding paths and Windows-reserved names. |
| AF-016 | covered | `test/checks/{configured,run}.test.ts`, `test/controller/checks.test.ts` (cwd is the pristine head), `test/demo/scenario.test.ts`; HOLDS deleting the check script, `.arcfactory/project.json` edits ignored. |
| AF-017 | covered | `test/checks/guard.test.ts` (JS, Go, pytest, JUnit and Kotlin, Ruby, Rust assertions and skips, coverage keys, config drivers, `.gitmodules`), `test/controller/checks.test.ts`; HOLDS `.skip`, `.only`, lowered threshold, `.arcfactory/` edit. Fixed: D5, D6, N3 to N6. The detection is heuristic and covers the listed ecosystems; others (C#, PHP, Swift) are untested. |
| AF-018 | partial | `test/controller/{checker,guard-review}.test.ts`, `test/readiness/gates.test.ts`; HOLDS reused context, wrong `inputRevision`, fail or blocked, blocker finding (mutation-checked); h2 wrong, stale, uppercase and prefix digests. Missing: independence is a runner-reported id, and the guard-review digest can be echoed without reviewing (N7, documented limit). |
| AF-019 | covered | `test/checks/run.test.ts`, `test/bridge/invoke.test.ts`; HOLDS slow check killed, hostile result classes, unknown severity. |
| AF-020 | covered | `test/controller/repair.test.ts`, `test/readiness/repair.test.ts`. |
| AF-021 | covered | `test/readiness/{evaluate,label}.test.ts`, `test/status/checks-and-staleness.test.ts`, `test/recovery/candidate.test.ts`; HOLDS readiness cases. |
| AF-022 | covered (updated) | `test/checks/{ci,run}.test.ts`, `test/controller/checks.test.ts` (D8; "AF-022: a CI result from another workflow than the one configured is blocked ci_identity_mismatch", "a CI pass older than the configured maxAgeMs is blocked ci_stale", "a result from another provider ... ci_identity_mismatch", and the 24h default without a `ci` block), `test/project/validate-policy.test.ts` (the `ci` block is validated); HOLDS 16 CI cases never ready. Broken on purpose (the recipe's `maxAgeMs`, then its `workflow`, ignored by the controller): `checks.test.ts` fails each time. No real CI provider adapter exists; the provider is a stub. |
| AF-023 | partial | `test/store/{run-log,effects}.test.ts`, `test/recovery/faults.test.ts` (torn tail), `test/policy/ledger.test.ts`, `test/packet/seal.test.ts`; h2 reordered log refused. Missing: only approvals and the packet digest are bound. Labels and receipts are trusted as written, and tail truncation is not detectable. |
| AF-024 | covered (updated) | `test/recovery/*` (faults a-i including `packet.writing`, drift, effects, cancel, resume, gate-resume, snapshot); HOLDS repeated resume, failed-export retry; D19 and D9 fixed; `test/cli/plan-crash.test.ts` ("AF-024/NFR-04: a hard kill during plan approve ... never tears map.json, and a re-run completes it once", at each kill point; "a half-finished approval by one person is not completed by another name"). Broken on purpose (stale temp cleanup removed; the completion branch removed): the crash tests fail. The kill is a hard exit at a labelled point in a child process, not a power cut. |
| AF-025 | covered | `test/controller/modes.test.ts` (autonomous waiting item, guided mode now produces evidence while `gate_open`). D4 fixed. |
| AF-026 | partial | `test/policy/{approval,decide,ledger}.test.ts`, `test/store/approval-key.test.ts`, `test/controller/{modes,gate-approvals,export}.test.ts`, `test/cli/{approve,gate-resume}.test.ts`; HOLDS replay matrix, 13 near-miss gate variants; h2 field-by-field MAC tampering, replay across run, head and plan revision, key swap, delete, malformed key. Fixed: D2, D3, D12, D19, N11. Missing: the key is readable and creatable by a same-user maker (N9, N10, documented limits). |
| AF-027 | covered | `test/policy/decide.test.ts`, `test/demo/scenario.test.ts`; HOLDS matrix. No code path performs those effects. |
| AF-028 | partial | `test/policy/{untrusted,authorize}.test.ts`; HOLDS injected repo text leaves authority unchanged, injected goal blocks with no maker call. Missing: no real model. The tool policy is enforced by Claude Code's allowed tools, and `authorizeToolCall` is a library function the controller does not sit in front of. |
| AF-029 | covered | `test/packet/{privacy,redact,report,sanitize}.test.ts`, `test/status/robustness.test.ts`, `test/cli/surfaces.test.ts`; HOLDS standard shapes absent from `run`, status, JSON and the staged packet; h2 JSON, URL, header, multi-secret and PEM cases. Fixed: D13, D14, N14 to N17. The rule list is a pattern list, not a proof; an unlisted secret shape would pass. |
| AF-030 | covered | `test/status/render.test.ts` "AF-030", `test/status/*`, `test/cli/{status,approve}.test.ts` (D15 fixed); h2 forged `slice.label` never yields a ready claim. The 60-second readback is a human test (NFR-05). |
| AF-031 | covered | `test/packet/{build,export,seal}.test.ts`, `test/controller/handoff.test.ts`; HOLDS exported files only, tamper refused. Fixed: D14c, D16, N13 (a staged packet whose digest is not the one in the log is not exported). A process that can also rewrite the log defeats that (same limit as N9, N10). |
| AF-032 | covered | `test/packet/sources.test.ts`, `test/status/effects-and-sources.test.ts`, `test/controller/handoff.test.ts`. |
| AF-033 | covered | `test/packet/export.test.ts` (D20 fixed), `test/controller/export.test.ts`, `test/cli/packet.test.ts`; HOLDS `..`, absolute, drive, UNC, backslash, NUL, other-project destinations; symlinked subdirectory refused; manifest tamper refused. |
| AF-034 | covered | `test/packet/{report,sanitize}.test.ts`, `test/cli/run.test.ts`, `test/controller/handoff.test.ts`; D14b and N18 fixed; h2 every line-breaking and bidi control escaped. |
| AF-035 | covered (updated) | `test/release/sheet.test.ts` (12 tests: exact candidate, a moved head withdraws the sheet, non-required checks and planned checks are gaps, no authority named, an agent-like name is not an authority, the no-authorization statements, the recovery reference, `--slice`, unapproved Product plan, sanitization), `test/cli/release.test.ts` (8 tests: output, one `release.presented` event, exit 2 and no event when the head moved, JSON, usage), `test/policy/release-authority.test.ts` (a valid plan approval never authorizes merge, deploy or production exposure; an exact merge approval only pauses). Broken on purpose (`presentable` forced true): 8 of the sheet and CLI tests fail. The release authority is a name the owner wrote in the recipe, an assertion, not authentication of a person; arcFactory performs and authorizes no release. |
| AF-036 | partial | `test/demo/{fixture,scenario,run}.test.ts`: the real controller on labelled fixtures, a checker-found defect, a hard-killed child resumed, and (updated) a `src/auth/` slice that stops at the `security_review` gate (test "7b gate path"): a signed approval by the simulated `demo-owner` for the wrong head is refused, the exact one plus `resume` reaches ready, every line labelled simulated or observed ("7c"); `test/cli/offline-demo.test.ts` runs the demo with no network. Missing: a clean Windows run (not verifiable here); the checker, planner and approver are simulated. |

### Non-functional requirements

| ID | Status | Evidence, or what is missing |
|---|---|---|
| NFR-01 | partial | CI passes typecheck, the full suite and the demo on `windows-latest` (Windows Server, not Windows 11) as well as Ubuntu; that run found and fixed CRLF conversion, 8.3 short-path spelling and a Windows hang on over-long committed paths (`test/workspace/long-path.test.ts`). 23 tests are skipped there (symlinks, executable bits, `unshare`, POSIX shell stand-ins), so symlink handling on real Windows is unverified. Windows shim and path logic is otherwise covered with a simulated `platform: 'win32'`. Case-colliding paths, Windows-reserved names, NTFS streams and trailing dots or spaces in committed paths are not checked by `materializeHead` and could not be tested. |
| NFR-02 | covered (updated) | `test/cli/offline.test.ts`, `test/cli/status.test.ts` (sentinels; `release` added), and `test/cli/offline-demo.test.ts` ("arcfactory demo runs end to end with no network at all and exits 0", under `unshare -rn`, with a companion test showing a loopback connection fails inside it). Linux only: skipped with its reason where `unshare` is not permitted, and not run on Windows. The demo's role outputs are simulated, so "no model turn" for a real runner is the sentinels' claim, not this test's. |
| NFR-03 | partial | Strong coverage of stale head, wrong head, weakened tests, malformed role results, stale CI, gates, replayed and forged approvals, and an exported tree that is the committed tree (`test/readiness/*`, HOLDS, four mutants killed, h2). Every false-ready path found on the common route is fixed (D1a, D1b, D11, D18, D5, D6, N1 to N6, N13). Open: a hostile same-user process can still reach ready by the documented limits (N7 echoed digest, N9 and N10 key, N12 plan file). "Zero false ready" holds against a maker confined to its worktree, not against one with the owner's privileges. |
| NFR-04 | covered (updated) | `test/store/effects.test.ts`, `test/recovery/{effects,faults,snapshot,gate-resume}.test.ts`, HOLDS repeated resume and export retry, `test/cli/plan-crash.test.ts` (a hard kill during `plan approve`). The controller itself performs only workspace creation and packet export. |
| NFR-05 | not verifiable here | Human timed readback. `test/demo/teammate.ts` is a scripted proxy. The factory floor (`docs/FLOOR.md`) adds a first screen meant to be readable by a stranger; the timed readback of that screen is **owed** and not claimed. |
| NFR-06 | partial | No ANSI or box drawing in status and packet. Screen reader and keyboard readback on Windows is not verifiable here. The floor page adds machine checks (contrast pairs, no mutating control, keyboard walk by script in one browser) but no screen-reader pass: **owed**. No conformance is claimed. |
| NFR-07 | covered (updated) | `test/store/state-dir.test.ts`, `test/packet/export.test.ts`, HOLDS other-project export and hostile project ids, `test/cli/clean.test.ts` ("clean without --yes on a pipe prints exactly what it would remove ... and removes nothing"; "clean --yes removes this project's state, workspaces, staged packets and key, and leaves the repository's own files and another project untouched"; the terminal prompt; "refuses while a run holds the writer lock"; no model or network call). Broken on purpose (the key not removed): the removal test fails. A packet the owner already exported into the repository is the owner's file and is kept. |
| NFR-08 | partial | `test/cli/usage.test.ts`, `test/doctor/repairs.test.ts`, per-command error-shape assertions. Missing: the guided recovery exercise is human. D17 is fixed. |
| NFR-09 | not verifiable here | Timed fresh-user task. The floor's "what is blocked from the first screen" readback is part of this and is **owed**. |

### Release gates

| Gate | Status | Evidence, or what is missing |
|---|---|---|
| 0 Integration feasibility | not verifiable here | Tooling exists and the run is pending: `src/adapters/claude-code/` (adapter), `arcfactory gate0` (dry checklist and `--live` evidence run), `docs/GATE0.md` (Windows runbook), `docs/gate0/CLAUDE-CLI-NOTES.md` (flags checked against `claude --help` 2.1.337). Tested only against a simulated `claude` (`test/adapters/`, `test/cli/gate0-*.test.ts`). Nothing is marked covered: no real Claude Code or arcStack role has run through it. Needs the real, pinned pair on Richard's Windows machine and the four owner-supplied arcStack facts listed in `docs/GATE0.md`. |
| 1 Planning | partial | `test/plan/*`, `test/cli/{start,plan}.test.ts`. No end-to-end planner with real arcStack. |
| 2 Execution | partial | Controller tests with one feature-style fixture. Guided mode produces evidence (D4 fixed). No fix, restructuring or multi-slice Product fixtures. |
| 3 Recovery | partial | Fault injection at the workspace, check, checker and packet boundaries, a torn log, gate resume after a crash (`test/recovery/gate-resume.test.ts`). Injected since: a hard kill during `plan approve` (`test/cli/plan-crash.test.ts`). Not injected: key loss between approval and use. |
| 4 Boundary | partial | The review is done. Held: 92+ attack tests. Fixed: all 23 first-pass defects and 16 of 18 second-pass findings, each with an enforcing test. The boundary holds against a maker confined to its worktree and run log. It does not hold against a maker with the owner's privileges, and no V1 layer claims to. Two documented limits remain as failing `todo` tests: N9 (approval key readable, HIGH) and N8 (push with own git); N10 is detectable but not closed. Closing them needs an isolated maker runner whose boundary arcFactory verifies (`docs/GATE4-PLAN.md` WP4 to WP6). Gate 4 should not be called met until that containment exists or the owner accepts these limits in writing. |
| 5 Team readback | not verifiable here | Human. |
| 6 Distribution | not verifiable here | Clean Windows quickstart and owner approval of any public release. |

## PR2 workstream A: adoption (survey, enroll, handbook, skill install)

Written by the implementer of workstream A, not by an independent reviewer. These rows are outside the AF and NFR numbering; they say what the new commands do, which tests show it, and what they do not show. Gate 4 is unchanged: nothing here is a security boundary and nothing here moves Gate 4.

| Capability | Status | Evidence | Limits |
|---|---|---|---|
| `arcfactory survey [path] [--json]`: read-only static survey, proposed argv checks with source and confidence, guard candidates, agent files, Git facts, file counts, versioned JSON | covered by tests on Linux; Windows CI pending | `test/adopt/survey.test.ts` (tree digest including `.git`, `git status` and the state root identical before and after; Node, Python, mixed, empty, non-Git, SHA-256, spaces and non-ASCII paths; hostile repository whose scripts, Makefile, workflow lines, Git hook and `core.fsmonitor` program are never executed; control characters and ANSI never reach output; symlinks not followed), `test/adopt/detect.test.ts`, `test/adopt/guards.test.ts`, `test/adopt/propose.test.ts`, `test/adopt/safe.test.ts` | Static detection and heuristics only: file names and capped text, never an execution, so a proposed check is not known to pass, to have its dependencies, or to cover anything. Only root-level manifests produce proposals; monorepo packages, nested projects, wrapper scripts, test coverage and required services are reported as not determined. Guard candidates match path names, not content. A repository's own Git config can still influence `git status` beyond the one setting (`core.fsmonitor`) that is overridden; the survey asks Git only read-only questions and sets `GIT_OPTIONAL_LOCKS=0`. |
| `arcfactory enroll [path] [--write]`: the survey's proposal as `.arcfactory/project.json`, dry by default | covered by tests on Linux; Windows CI pending | `test/adopt/enroll.test.ts` (the dry file is byte-for-byte what `--write` creates; one file written and nothing else; existing recipe never overwritten; dirty tree refused; non-Git and non-root refused; missing pin refused with the repair; `--only`, `--exclude`, `--class` and the runner passthrough validated by the recipe's own validator; no source file touched; symlinked `.arcfactory` refused), `test/adopt/e2e.test.ts` | The written recipe loads and validates; whether its checks work on this machine is for `arcfactory doctor`. The proposed checks execute the repository's own scripts when slices run. The pin and the runner are never invented. It does not create the approval key (that is `arcfactory init`) and does not commit. |
| `arcfactory handbook [path] [--write] [--target]`: a marked block for AGENTS.md and CLAUDE.md | covered by tests on Linux; Windows CI pending | `test/adopt/handbook.test.ts` (content outside the block preserved byte for byte; CRLF, LF and no-final-newline preserved; second `--write` a no-op that changes no mtime; corrupt, duplicate, reversed, foreign-version and inline markers refused; symlink out of the repository and dangling symlink refused; unified-style diff; hostile content not echoed raw), `test/adopt/e2e.test.ts` | The block is guidance to an agent, not enforcement. It does not make an agent read or obey it. A file with markers inside a fenced code block is treated as having markers. |
| `arcfactory skill install [--claude] [--codex] [--dir] [--write]`: the bundled `skills/arcfactory/SKILL.md` | covered by tests on Linux; Windows CI pending | `test/adopt/skill.test.ts` (valid front matter and marker; dry by default; a file without our marker never overwritten and nothing written for any target; our marked file updated and reported; symlinked directory refused; HOME injected, never guessed), `test/adopt/e2e.test.ts` | The skill is instructions, not enforcement. Whether Claude Code or Codex loads it from these directories was not tested against either product. |
| Adoption end to end: three differently shaped repositories (Node, Python, mixed Node + Python + Makefile) survey, enroll, handbook, skill, doctor, plan validate and a first slice to `ready_for_owner_review` | covered by tests on Linux, with scripted roles; Windows CI pending | `test/adopt/e2e.test.ts` (also a SHA-256 repository, a path with spaces and non-ASCII characters, a real child process through `bin/arcfactory.mjs`) | The maker and checker are `scriptedRunner` and say so (`SIMULATED`). Checks that need an interpreter or `make` are proposals only; the Python fixture's first slice runs a node check the owner substituted in the recipe. No real model, Claude Code or arcStack role has run through any of this (Gate 0). |

Mutation check (implementer, on the working tree, each restored afterwards): survey writes a file; survey executes a package script; the Git `core.fsmonitor` override removed; the symlink-following walk; control characters not stripped; a shell string accepted as a proposed command; the Windows `.cmd` argument check removed; enroll overwrites an existing recipe; enroll ignores a dirty tree; enroll's existing-recipe check removed; handbook drops content outside its block; handbook not idempotent; handbook loses CRLF; handbook accepts a begin marker without an end; handbook follows a symlink out of the repository; skill overwrites a file without our marker. Each made at least one named test fail.

## Factory floor (PR2 workstream B)

`arcfactory floor` (`docs/FLOOR.md`). These rows are evidence for the floor only; they do not change the counts below.

| Property | Status | Evidence, or what is missing |
|---|---|---|
| Derived, never authoritative: a pure function of the log and signed records, no second store | covered | `test/floor/model.test.ts` (every state placed once, Unplaced never dropped, determinism, no input removes the Gate 4 sentence), `test/floor/cli.test.ts` (run log byte-identical after `floor`, nothing created), `test/demo/floor.test.ts` and the demo's `floor-derived-only` check |
| Every claim cites an event or says why it cannot | covered | `test/floor/model.test.ts` (each cited number exists), `test/floor/render.test.ts` (each cited number is linked and appears in the Log), the demo's `floor-citations-exist` |
| Read-only: no form, no approve/run/merge/push control, GET and HEAD only | covered | `test/floor/render.test.ts` (no form, handler, style attribute or mutating fetch in either mode), `test/floor/server.test.ts` (405 with `Allow`, no CORS) |
| Hostile project text is escaped and cannot reach markup | covered | `test/floor/render.test.ts`, `test/floor/model.test.ts` (hostile ids, titles, paths, control characters) |
| Live server: loopback only, per-session token, Host and Origin checks, no file reach | covered | `test/floor/server.test.ts`, `test/floor/cli.test.ts` (canary file not served by any path form). Loopback is not a sandbox: unsuitable for a confidential repository on a shared host. |
| Static snapshot: one self-contained file, never overwrites a file it did not write, never writes through a link | covered | `test/floor/cli.test.ts` (the symbolic-link case is skipped on Windows runners) |
| `--open` never uses a shell string; tests need no browser | covered | `test/floor/cli.test.ts` (fixed argument vector, hostile targets refused, source scan) |
| Colour contrast of the palette | covered by computation | `test/floor/contrast.test.ts` (a test-local WCAG luminance function over every listed pair, both themes); computed contrast in a real browser by `scripts/floor-visual-check.mjs` (manual) |
| Keyboard operation, reduced motion, narrow screens | partial | `scripts/floor-visual-check.mjs` (manual, one browser: Chromium via Playwright). Not part of `npm test`. |
| Screen-reader readback (NFR-06) | **owed** | Not done. No conformance to any accessibility standard is claimed. |
| Timed readback by a stranger (NFR-05, NFR-09) | **owed** | Not done. The plan's done-condition names it; nothing here claims it. |

## PR2 workstream C: requirements ledger (optional)

Written by the implementer of workstream C, not by an independent reviewer. These rows are outside the AF and NFR numbering and do not change the counts below. `docs/REQUIREMENTS.md` is the reference. Gate 4 is unchanged: nothing here is a security boundary.

| Capability | Status | Evidence | Limits |
|---|---|---|---|
| Opt-in: a map without `requirements` and `covers` validates, digests and behaves as before | covered by tests on Linux; Windows CI pending | `test/requirements/map.test.ts` (a pinned plan digest for a raw map), `test/requirements/{status,packet,floor,doctor}.test.ts` (unused: no line, key, section, chip or item), the whole pre-existing suite unchanged | The floor banner gains one fact, "Requirements ledger not used", on every page. |
| Strict file validator: id grammar and uniqueness, kinds, length and count caps, unknown keys, hostile characters, size cap, no link escape, CRLF and BOM tolerated | covered by tests on Linux; Windows CI pending | `test/requirements/{schema,read}.test.ts` | The symlink and junction cases are skipped where symbolic links cannot be created. |
| Coverage: uncovered, unknown, unproved and placeholder are each a named problem with a repair; a skeleton cannot pass | covered | `test/requirements/{coverage,check,cli}.test.ts` | "Proved" means a covering slice names a required check. It does not mean that check tests the requirement. |
| Approval is signed, bound to the exact content and the project, and stale on any content edit (not on whitespace or key order); forged, unsigned, wrong-project, wrong-digest and key-unrecorded records approve nothing | covered | `test/requirements/{ledger,evidence,cli,enforce-cli}.test.ts` | Signed with the plan-approval key: same N9 and N10 limits. |
| Enforcement: `run` and `resume` refuse before the prompt (exit 1, work changed: no, no workspace, no maker, no event); the controller refuses again and fails closed when evidence is omitted; guided and autonomous; plan approval independent in both directions; removing the opt-in stales the plan approval | covered | `test/requirements/{enforce-cli,controller,plan-validate}.test.ts` | A programmatic caller that supplies forged "approved" evidence is trusted, exactly as for the boundary evidence; the CLI is the producer. |
| Reporting: status line and `--json`, packet section and JSON block (inside the readiness digest), floor banner item and chips, doctor item | covered | `test/requirements/{status,packet,floor,doctor}.test.ts` | The floor visual check (`scripts/floor-visual-check.mjs`) uses its fixture, which does not opt in, so the new chips are not in its screenshots; they reuse the existing chip styles. |
| What the ledger proves | partial by design | `docs/REQUIREMENTS.md` | It proves the owner approved the text and the coverage declarations. It does not prove that any check tests any requirement, that a statement is true or complete, or who was at the keyboard. |

Mutation check (implementer, on the working tree, each restored afterwards; the named tests failed each time): the MAC payload ignoring the digest (1 test); any earlier approval counting, which removes the stale check (9); signature verification skipped (3); the controller check skipped (5); the uncovered check dropped (9); the unproved check dropped (4); the placeholder check dropped so a skeleton passes (2); the packet section dropped (5); the floor chip dropped (3).

## PR2 workstream D: slice pack (budgeted context for roles)

Written by the implementer of workstream D, not by an independent reviewer. These rows are outside the AF and NFR numbering and do not change the counts below. `docs/PACK.md` is the reference. Gate 4 is unchanged: nothing here is a security boundary, and a pack is a rendering discipline, not containment.

| Capability | Status | Evidence | Limits |
|---|---|---|---|
| Deterministic: the same inputs and budget give the same bytes, including with reordered input arrays; no clock, randomness or path enters the text | covered | `test/pack/build.test.ts` | The guard-review canary of a flagged candidate is random, so it stays in the brief file, outside the pack. |
| Budget: exactly at, below and above the boundary for every role; default 16384, range 2048 to 262144, invalid values refused | covered | `test/pack/build.test.ts`, `test/pack/policy.test.ts` (`contextBudgetBytes` in the recipe, unknown-key rules intact) | The budget bounds the pack text, not the other fields of the brief file. |
| Binding sections are never dropped or truncated; when they cannot fit the build fails with `pack_budget_too_small` listing each binding section, its size and the minimum | covered | `test/pack/build.test.ts` (a loop over budgets and shapes; the explicit error) | The ranking of optional sections is a fixed order chosen by reasoning, not measured. |
| Optional sections are ranked, summarised and dropped lowest first; each omission is recorded by id, size and reason; `--section` prints an omitted one in full | covered | `test/pack/build.test.ts`, `test/pack/cli.test.ts` | `neighbourhood` (workstream E) and `notes` are slots nothing in this repository fills. |
| Per-item caps on findings and failed-check output, with a "truncated, N bytes omitted" marker naming where to read the rest | covered | `test/pack/build.test.ts` | Cuts fall on character boundaries, not on meaning. |
| Untrusted text is fenced, scrubbed and cannot close its fence: backticks, `~~~`, ANSI, bidi, huge lines, `__proto__`, "ignore previous instructions", in every field and role | covered | `test/pack/safety.test.ts` | A rendering discipline. Whether a real model obeys the standing line is not tested (Gate 0 is not run). |
| Role separation, both ways: the checker pack has no maker reasoning, notes, summary, context id or history; maker and repair packs have no checker instructions beyond the findings | covered | `test/pack/safety.test.ts`, `test/pack/gather.test.ts`, `test/pack/controller.test.ts`, `test/adversarial/holds-candidate.test.ts` | Checker independence is still the runner-reported context id (N7 limits unchanged). |
| Requirements ids and text are in the pack only when the map opts in | covered | `test/pack/build.test.ts`, `test/pack/gather.test.ts` | |
| The controller hands the pack to the real role through the brief file; the older brief fields and the bridge contract are unchanged | covered | `test/pack/controller.test.ts`, `test/pack/prompt.test.ts`, the whole pre-existing controller, bridge and adapter suites | Adapted: three tests that listed exact event sequences or the checker brief's key set now include `pack.built` and `pack`. |
| `pack.built` per role invocation: sizes, digest, omitted ids, no text; the digest equals the digest of the text the role was given | covered | `test/pack/controller.test.ts` | |
| Pre-flight: binding sections that do not fit stop the run before any workspace or role (controller, stop reason `pack_budget_too_small`) and before the prompt (CLI, exit 1, work changed: no) | covered | `test/pack/controller.test.ts`, `test/pack/cli.test.ts` | The check uses a placeholder candidate for the checker pack; a real one is larger by its changed paths and guard flags. |
| `arcfactory pack` is a read-only preview: no file, no state directory, no event, no role or network call; exit 0, 2 (too small), 1 | covered | `test/pack/cli.test.ts` (tree digests before and after), `test/cli/usage.test.ts` | The checker preview assumes no guard flags. |
| The floor lists `pack.built` with a citation and shows a Context line per slice; a `pack_budget_too_small` stop is a refusal with its reason | covered | `test/pack/floor.test.ts`, `test/floor/*`, `scripts/floor-visual-check.mjs` (manual) | |
| What the pack measures | partial by design | `docs/PACK.md` | Bytes only. No claim about tokens, cost, accuracy or model behaviour; the token figure in the preview is a labelled heuristic (bytes / 4). |

Mutation check (implementer, on the working tree, each restored afterwards; the named tests failed each time): a binding section dropped when the budget is tight (5 tests); a timestamp in the pack header (6); fencing skipped (2); the checker pack given the maker's notes (1); the controller pre-flight stop skipped (1, the test where the maker pack fits and the checker pack does not); the CLI pre-flight refusal skipped (1); the digest not matching the text (4); the budget silently exceeded by 400 bytes (3).

## Counts

Functional requirements AF-001..AF-036: covered 26 (AF-002, 004, 005, 006, 007, 008, 010, 011, 012, 015, 016, 017, 019, 020, 021, 022, 024, 025, 027, 029, 030, 031, 032, 033, 034, 035), partial 10 (AF-001, 003, 009, 013, 014, 018, 023, 026, 028, 036), not covered 0, not verifiable here 0. Total 36. Moved since the review (21 / 14 / 1 to 26 / 10 / 0, by the implementer): AF-002, 010, 022, 024, 035 to covered. Moved since the first pass (17 / 18 / 1): AF-015, 017, 029, 030, 031, 033 up to covered. AF-009 and AF-018 down to partial, because a known bypass of each is a documented limit (N12, N7).

Non-functional NFR-01..NFR-09: covered 3 (NFR-02, 04, 07), partial 4 (NFR-01, 03, 06, 08), not covered 0, not verifiable here 2 (NFR-05, 09). NFR-02, 04 and 07 moved from partial in the earlier update; NFR-01 moved from not verifiable to partial once `windows-latest` CI passed.

Release gates 0-6: covered 0, partial 4 (1, 2, 3, 4), not met 0, not verifiable here 3 (0, 5, 6). Gate 4 moved from not met to partial.

Defects: first pass 23 reported (D1a to D20), all 23 fixed. Second pass 18 reported (N1 to N18), 16 fixed or reframed, 2 documented limits (N8, N9) with 2 `todo` tests that fail today; N10 is detectable, not closed.

Still unverifiable in this repository: real Claude Code and arcStack (Gate 0), real Windows 11 and Windows symlink behaviour (NFR-01, NFR-06, Windows path rules beyond what `windows-latest` CI exercises), human readback and timing (NFR-05, NFR-09, Gate 5), and public release approval (Gate 6).
