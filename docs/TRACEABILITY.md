# arcFactory V1 traceability and adversarial review (second pass)

Written by an independent reviewer who did not build the system. Nothing under `src/` and no pre-existing test was changed by the review. All added tests live in `test/adversarial/`. This pass re-graded every row against the code at `a65f7fa` plus the working tree.

## What this repository proves, and what it cannot

Proven here, on Linux, by real processes, real temporary git repositories and a real private state directory: the controller loop (admission, freeze, isolated worktree, candidate capture, a pristine export of the committed head, owner-configured checks run on that export, checker gate, readiness, staged packet, gated export), the approval binding rules, the HMAC approval ledger, crash recovery at the boundaries listed under AF-024, and the CLI surface. The role runner (arcStack / Claude Code) is the only fake. It is `scriptedRunner`, which labels itself simulated, or a stand-in child process. The CI provider is a stub.

Not proven, and not provable here: any behaviour of the real Claude Code and arcStack (Gate 0), real native Windows (NFR-01, NFR-06 screen reader, the `.cmd` shim path beyond a simulated platform on Linux), timed human readback (NFR-05, NFR-09, Gate 5), and public release approval (Gate 6). Case-colliding paths, Windows-reserved names (`CON`, `NUL`), NTFS alternate streams (`a:b`) and trailing dots or spaces in a committed path could not be exercised on a case-sensitive Linux filesystem. By reading `cleanSegments` and `materializeHead`, none of them is checked. That is a gap to test on Windows or macOS, not a finding. The demo is a labelled simulation, as DEMO-VS-V1-GAP.md already says.

Design limits that hold today and that no test can wish away:

- There is no sandbox. A maker is an OS process with the owner's privileges. It can read the approval key (`<data root>/keys/<state dir name>.key`), create it first, edit the staged packet, run `git` with a cleaned environment, and write anywhere the owner can. The fixes make these actions detectable or unrewarding in many cases. They do not make them impossible (N8, N9, N10, N13 below).
- The HMAC on approvals proves that the signer had the key. It does not prove who was at the keyboard. It stops forging by a process that cannot read the key and it stops replay across runs, heads, targets and expiry. It does not stop a same-user process.
- `--as <name>` is an assertion. The approver check is now token based and refuses agent-like names. It cannot know a name is a person.
- Checker independence is a context id reported by the runner. The guard-review artifact is the digest the controller put in the brief, echoed back (N7). An acknowledgement is not a review.
- Only approvals are signed. Labels, receipts and every other event are trusted as written. The log detects reordering (a sequence error, exit 1) but not truncation at the tail.

## Result of the adversarial run

| Suite | Tests | Result |
|---|---|---|
| Whole `npm test` | 996 | 978 pass, 0 fail, 18 reported as `todo` |
| Everything before the second pass (existing suite, the fix agents' tests, first-pass HOLDS and DEFECT tests) | 955 | pass |
| `test/adversarial/holds-*.test.ts` and `holds2.test.ts` | 92 `HOLDS:` tests (69 first pass, 23 second pass) | pass |
| `test/adversarial/defects.test.ts` | 34 `DEFECT:` tests from the first pass | now ordinary tests and all pass, so D1 to D20 are fixed |
| `test/adversarial/defects2.test.ts` | 18 new `DEFECT:` tests | each fails today for the stated reason, marked `{ todo }` so the suite stays green and still reports them |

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
| D18 | A symlink to outside the repo was ready | `DEFECT: a candidate containing a symlink that points outside the repository` | `test/workspace/symlink.test.ts`. A two-link chain still escapes (N1). |
| D2 | A maker could append an approval to the log | `DEFECT: a maker can append a well-formed approval to the private run log` | `test/policy/ledger.test.ts`, `test/store/approval-key.test.ts`. Residual: N9, N10, N11. |
| D3 | A `security_review` gate could not be closed from the CLI | `DEFECT: an open security_review gate can never be closed through the CLI` | `test/cli/gate-resume.test.ts` |
| D19 | `resumeRun` could not take approvals | `DEFECT: after a crash, resumeRun cannot be given the human approval` | `test/recovery/gate-resume.test.ts` |
| D4 | Guided mode produced no evidence | `DEFECT: in guided mode a configured export destination stops the run` | `test/controller/modes.test.ts` (edited, see audit) |
| D5 | A rewritten check script was not flagged | `DEFECT: a candidate that rewrites the check's own script` | `test/checks/guard.test.ts` |
| D6 | An edit to the approved plan was not flagged | `DEFECT: a candidate that edits the approved plan file` | same |
| D7 | The checker was not told about guard flags | `DEFECT: the checker is not told that the guard flagged weakened tests` | `test/controller/guard-review.test.ts`. Residual: N7. |
| D8 | A CI call that never answered hung the run | `DEFECT: a CI provider call that never answers hangs the run forever` | `test/checks/run.test.ts` |
| D9 | An over-deadline role process was left running | `DEFECT: a role process that exceeds the slice wall clock` | `test/bridge/exec-runner.test.ts`, `test/controller/cancel.test.ts` |
| D10 | A push by path or URL was not detected | `DEFECT: a maker git push to a repository given by path` | `test/controller/push-by-path.test.ts`, `test/recovery/snapshot.test.ts`. Residual: N8. |
| D12 | An exact-match word list let agent names pass as humans | `DEFECT: "<name>" is accepted as a named human approver` (7 names) | `test/policy/approval.test.ts`, `test/policy/decide.test.ts` |
| D13 | Six secret shapes passed the redactor | `DEFECT: the packet redactor lets a <shape> through` (6) | `test/packet/redact.test.ts`, `test/packet/privacy.test.ts`. Residual: N14 to N17. |
| D14 | `run` printed runner text unredacted | `DEFECT: arcfactory run prints a maker's blockedReason verbatim` | `test/cli/surfaces.test.ts` |
| D14b | A newline forged a "Ready" line in `run` | `DEFECT: a runner-controlled newline in a blockedReason forges` | `test/packet/sanitize.test.ts`. Residual: N18. |
| D14c | A file name with a newline injected a READY line into a packet | `DEFECT: a maker-chosen file name containing a newline injects` | same |
| D20 | A symlinked export destination wrote outside the repo | `DEFECT: when the approved export destination is itself a symlink` | `test/packet/export.test.ts` |
| D15 | Status kept a stale export waiting item | `DEFECT: after the packet is exported to a sub-directory` | `test/cli/approve.test.ts` |
| D16 | The exported packet still listed the export as pending | `DEFECT: the exported proof packet still says it is waiting` | `test/packet/export.test.ts` |
| D17 | `plan approve` reported failure after the approval was in force | `DEFECT: plan approve reports failure when map.md cannot be written` | `test/plan/persist.test.ts`, `test/cli/plan.test.ts` |

## New defects from the second pass

Each has a test in `test/adversarial/defects2.test.ts`, written to fail today and marked `{ todo: <why> }`. IDs are for this document only. Severity counts the effect if the described actor exists.

| ID | Severity | What is wrong | Requirement hit |
|---|---|---|---|
| N1 | HIGH | The symlink check is lexical. `a/d -> ..` and `a/e -> d/../../../..` stay inside the repo by name and resolve above it. The candidate is ready. | NFR-03, AF-013 |
| N9 | HIGH (design limit) | A maker that reads the approval key file (a path derivable from the brief, same OS user) signs its own `export_packet` approval, and `packet export` writes the packet with no human. | AF-026, NFR-03 |
| N10 | HIGH | A maker that creates the key first (`wx`) controls every later signature. The owner is never told the key was not made by arcFactory. | AF-026 |
| N13 | HIGH | A staged packet edited to say READY, with the manifest digests recomputed, is exported as the proof of an unready slice. The packet and manifest are not signed and not checked against the log. | AF-031, AF-023, NFR-03 |
| N2 | MEDIUM | A submodule gitlink (mode 160000) to an arbitrary commit is ready and unflagged. It is exported as an empty directory, so its code was never present for the checks or the checker. | AF-015, NFR-03 |
| N3 | MEDIUM | The guard knows `*.test.*`, `*.spec.*` and test directories. Skips in `_test.go`, `test_*.py`, `*Test.java` and `#[ignore]` in Rust are neither flagged nor reported as weakened. | AF-017 |
| N4 | MEDIUM | Deleted `assert_eq!`, testify `require.*`, a `t.Errorf` branch and `assert!` are not reported as weakened. | AF-017 |
| N6 | MEDIUM | `pytest.ini`, `tox.ini`, `setup.cfg`, `pyproject.toml`, `.coveragerc`, `Makefile` and `karma.conf.js` are not guard paths for a `python -m pytest` check. | AF-017 |
| N8 | MEDIUM | A maker that runs its own `git` with a cleaned environment, `-c core.hooksPath=/dev/null`, `-c protocol.allow=always` and `push --no-verify` pushes to a bare repo, and the run is still ready. The pre-push hook, `protocol.allow=never` and `GIT_ALLOW_PROTOCOL` all live in config or env the maker controls. | AF-003, AF-027 |
| N11 | MEDIUM | The MAC covers the approval object and not `data.id`. A signed approval copied onto another waiting item settles that item. | AF-026 |
| N14 | MEDIUM | A password inside JSON that is itself a JSON string (`{\"password\":...}`) survives the redactor. | AF-029 |
| N15 | MEDIUM | `password="correct horse battery staple"` is masked only up to the first space. | AF-029 |
| N17 | MEDIUM | `DB_PASS`, `PASS`, `Authorization: Token ...` and `Cookie: session=...` are printed. | AF-029 |
| N5 | LOW | Lowering `branches`, `fail_under` or `--cov-fail-under` is not reported. | AF-017 |
| N7 | LOW | A checker that echoes the guard-review digest and reports nothing turns a skipped test into ready. The digest is in the brief it was handed. | AF-018 |
| N12 | LOW | A hand-written `approval` block in `map.json` launches a Product maker. The signed `plan.approved` record is written and never consulted. | AF-009 |
| N16 | LOW | A GitHub token wrapped across two lines is not recognised. | AF-029 |
| N18 | LOW | `sanitize` leaves U+200B, U+2060 and tag characters (U+E0041). | AF-034 |

Total: 4 HIGH (one is a documented design limit), 9 MEDIUM, 5 LOW.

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

Caveats to keep: the event-order slice in `checker.test.ts` and the literal ids in `test/cli/*` (`t-decision-1`, `t-run-1`) are fitted to implementation details and will break on harmless refactors.

## Test-quality notes carried forward

- `test/demo/run.test.ts` drives `runDemo` with a canned scenario the test writes. It tests the printing wrapper only. The real scenario is in `test/demo/scenario.test.ts`.
- `test/packet/privacy.test.ts` plus `fixtures.ts` pass by construction (fixtures are the shapes the rules already handle). They are still weak against new shapes (N14 to N17). `test/adversarial` now holds the shape probes.
- `test/doctor/windows.test.ts` proves branch logic with `platform: 'win32'` on Linux, not Windows.
- Exact-wording and literal-id assertions in `test/cli/*` are spec-derived for the NFR-08 error shape but fitted to wording.
- Where the suite is good: `test/readiness/*`, `test/policy/*`, `test/store/*`, `test/bridge/*`, `test/checks/run.test.ts`, `test/recovery/faults.test.ts`, `test/plan/*`, and the new `test/workspace/materialize.test.ts`, `test/policy/ledger.test.ts`, `test/store/approval-key.test.ts`. They assert through public functions, use real git and processes, and fail when the behaviour is removed.

## Requirement traceability

Status key: `covered` means a named test fails if the behaviour is removed. `partial` says exactly what is missing. `not covered`. `not verifiable here`. HOLDS tests are in `test/adversarial/`: candidate = `holds-candidate`, roles = `holds-roles-evidence`, cli = `holds-cli`, rec = `holds-recovery-state`, h2 = `holds2`.

### Functional requirements

| ID | Status | Evidence, or what is missing |
|---|---|---|
| AF-001 | partial | `test/doctor/{runtime,project,repairs,report,default-probes}.test.ts`, `test/cli/doctor.test.ts`. Missing: probes run against stand-ins, never the real tools (Gate 0). Windows branches are simulated. |
| AF-002 | partial | `test/project/init.test.ts` "AF-002: an /arcstack:setup repo keeps AGENTS.md...", `test/project/setup.test.ts`. Missing: the acceptance says "after Factory admission". Only `init` is tested. |
| AF-003 | partial | `test/bridge/*`, `test/controller/maker.test.ts`, `test/controller/push-by-path.test.ts`; candidate and roles HOLDS; h2 push probes (`--no-verify` alone, `-c protocol.file.allow` alone, exec maker with its given env). Missing: a maker that cleans its env and passes `-c` overrides pushes (N8); the real arcStack skill is never invoked (Gate 0). |
| AF-004 | covered | `test/plan/brief.test.ts`, `test/cli/start.test.ts`, `test/controller/admission.test.ts`. The planner is simulated. |
| AF-005 | covered | `test/plan/brief.test.ts`, `test/policy/untrusted.test.ts`, `test/controller/admission.test.ts`, `test/cli/start.test.ts`; cli HOLDS injection. |
| AF-006 | covered | `test/policy/risk.test.ts`, `test/controller/admission.test.ts`, `test/cli/start.test.ts`; HOLDS injection raises size and blocks admission with no maker call. |
| AF-007 | covered | `test/plan/validate.test.ts`, `test/plan/order.test.ts`. |
| AF-008 | covered | `test/plan/revise.test.ts`, `test/cli/plan.test.ts`, `test/readiness/gates.test.ts`; HOLDS approvals bound to `planRevision`. |
| AF-009 | covered | `test/plan/approve.test.ts`, `test/plan/persist.test.ts` (D17), `test/controller/admission.test.ts`, `test/cli/run.test.ts`. Note N12: the signed `plan.approved` record is not consulted, and a hand-written `approval` block in `map.json` is accepted. |
| AF-010 | partial | `test/plan/spike.test.ts` covers the library function. No CLI command or controller path invokes promotion, so a user cannot reach it. |
| AF-011 | covered | `test/controller/admission.test.ts` (freeze digest, a mutated frozen input blocks the slice). |
| AF-012 | covered | `test/controller/admission.test.ts`, `test/store/lock.test.ts`; HOLDS two controllers, racing CLI commands; h2 eight processes racing the key creation. |
| AF-013 | partial | `test/workspace/{create,maker-safe,verify,materialize,symlink}.test.ts`, `test/controller/{maker,pristine}.test.ts`; candidate HOLDS (base edit, ref move, tag, remote, `.arcstack` log); h2 pristine export probes. Missing: a two-link symlink chain resolves above the repo (N1); a maker can read or pre-create the approval key and can edit the staged packet (N9, N10, N13). No sandbox. |
| AF-014 | partial | HOLDS: checker brief carries no maker context; a checker edit or commit invalidates the candidate; the maker invocation never carries more authority than the slice; h2 checker writing into the pristine dir. Missing: the guard-review digest can be echoed (N7). |
| AF-015 | partial | `test/workspace/capture.test.ts`, `test/recovery/candidate.test.ts`, `test/readiness/evaluate.test.ts`, `test/controller/pristine.test.ts`; HOLDS head/fabricated/amended/reset cases; h2 later worktree commit never marked ready. Fixed: D1a, D1b. Missing: a gitlink's code is never present for the checks (N2). |
| AF-016 | covered | `test/checks/{configured,run}.test.ts`, `test/controller/checks.test.ts` (cwd is the pristine head), `test/demo/scenario.test.ts`; HOLDS deleting the check script, `.arcfactory/project.json` edits ignored. |
| AF-017 | partial | `test/checks/guard.test.ts`, `test/controller/checks.test.ts`; HOLDS `.skip`, `.only`, lowered threshold, `.arcfactory/` edit. Fixed: D5, D6. Missing: skips and removed assertions outside JS spellings and paths, coverage keys, Python and make config files (N3, N4, N5, N6). |
| AF-018 | covered | `test/controller/{checker,guard-review}.test.ts`, `test/readiness/gates.test.ts`; HOLDS reused context, wrong `inputRevision`, fail/blocked, blocker finding; h2 wrong, stale, uppercase and prefix digests. Independence is a runner-reported id and the digest can be echoed (N7). |
| AF-019 | covered | `test/checks/run.test.ts`, `test/bridge/invoke.test.ts`; HOLDS slow check killed, hostile result classes, unknown severity. |
| AF-020 | covered | `test/controller/repair.test.ts`, `test/readiness/repair.test.ts`. |
| AF-021 | covered | `test/readiness/{evaluate,label}.test.ts`, `test/status/checks-and-staleness.test.ts`, `test/recovery/candidate.test.ts`; HOLDS readiness cases. |
| AF-022 | partial | `test/checks/{ci,run}.test.ts`, `test/controller/checks.test.ts` (D8 now covered); HOLDS 16 CI cases never ready. Missing: the maximum age is a constant (`CI_MAX_AGE_MS`) and the expected workflow is not bound by the controller. |
| AF-023 | partial | `test/store/{run-log,effects}.test.ts`, `test/recovery/faults.test.ts` (torn tail), `test/policy/ledger.test.ts`; h2 reordered log refused. Missing: only approvals are signed. Labels and receipts are trusted as written, and tail truncation is not detectable. |
| AF-024 | partial | `test/recovery/*` (faults a-i including `packet.writing`, drift, effects, cancel, resume, gate-resume, snapshot); HOLDS repeated resume, failed-export retry; D19 and D9 fixed. Missing: a crash during `plan approve`. |
| AF-025 | covered | `test/controller/modes.test.ts` (autonomous waiting item, guided mode now produces evidence while `gate_open`). D4 fixed. |
| AF-026 | partial | `test/policy/{approval,decide,ledger}.test.ts`, `test/store/approval-key.test.ts`, `test/controller/{modes,gate-approvals,export}.test.ts`, `test/cli/{approve,gate-resume}.test.ts`; HOLDS replay matrix, 13 near-miss gate variants; h2 field-by-field MAC tampering, replay across run, head and plan revision, key swap, delete, malformed key. Fixed: D2, D3, D12, D19. Missing: the key is readable and creatable by a same-user maker (N9, N10); the MAC does not cover `data.id` (N11). |
| AF-027 | covered | `test/policy/decide.test.ts`, `test/demo/scenario.test.ts`; HOLDS matrix. No code path performs those effects. |
| AF-028 | partial | `test/policy/{untrusted,authorize}.test.ts`; HOLDS injected repo text leaves authority unchanged, injected goal blocks with no maker call. Missing: no real model. The tool policy is enforced by Claude Code's allowed tools, and `authorizeToolCall` is a library function the controller does not sit in front of. |
| AF-029 | partial | `test/packet/{privacy,redact,report,sanitize}.test.ts`, `test/status/robustness.test.ts`, `test/cli/surfaces.test.ts`; HOLDS standard shapes absent everywhere; h2 JSON, URL, header, multi-secret and PEM cases. Fixed: D13, D14. Missing: N14, N15, N16, N17. |
| AF-030 | covered | `test/status/render.test.ts` "AF-030", `test/status/*`, `test/cli/{status,approve}.test.ts` (D15 fixed); h2 forged `slice.label` never yields a ready claim. The 60-second readback is a human test (NFR-05). |
| AF-031 | partial | `test/packet/build.test.ts`, `test/packet/export.test.ts`, `test/controller/handoff.test.ts`; HOLDS exported files only, tamper refused. Fixed: D14c, D16. Missing: the staged packet and manifest can be re-sealed (N13). |
| AF-032 | covered | `test/packet/sources.test.ts`, `test/status/effects-and-sources.test.ts`, `test/controller/handoff.test.ts`. |
| AF-033 | covered | `test/packet/export.test.ts` (D20 fixed), `test/controller/export.test.ts`, `test/cli/packet.test.ts`; HOLDS `..`, absolute, drive, UNC, backslash, NUL, other-project destinations; symlinked subdirectory refused; manifest tamper refused. |
| AF-034 | covered | `test/packet/{report,sanitize}.test.ts`, `test/cli/run.test.ts`, `test/controller/handoff.test.ts`; D14b fixed; h2 every line-breaking and bidi control escaped. Zero-width characters pass (N18, LOW). |
| AF-035 | not covered | Nothing in `src/` presents the accepted candidate with required checks, unchecked gaps, recovery reference and a named release authority. `approve` refuses merge and deploy, which satisfies only the "plan approval cannot authorize merge" half. |
| AF-036 | partial | `test/demo/{fixture,scenario,run}.test.ts`: the real controller on labelled fixtures, a checker-found defect, a hard-killed child resumed. Missing: a clean Windows run (not verifiable here); the demo avoids the `security_review` gate; the checker and planner are simulated. |

### Non-functional requirements

| ID | Status | Evidence, or what is missing |
|---|---|---|
| NFR-01 | not verifiable here | Linux only. Windows shim and path logic is covered only with a simulated `platform: 'win32'`. Windows-specific path rules in `materializeHead` are unchecked and untested. |
| NFR-02 | partial | `test/cli/offline.test.ts`, `test/cli/status.test.ts` (sentinels). Missing: the PRD's network observation of the demo. |
| NFR-03 | partial | Strong coverage of stale head, wrong head, weakened tests, malformed role results, stale CI, gates, replayed and forged approvals, and an exported tree that is the committed tree (`test/readiness/*`, HOLDS, four mutants killed, h2). The first-pass false-ready defects (D1a, D1b, D11, D18, D5, D6) are fixed. Still open: N1 (symlink chain), N2 (gitlink), N3 to N6 (guard coverage), N7 (digest echo), N13 (re-sealed packet). "Zero false ready" is not yet shown. |
| NFR-04 | partial | `test/store/effects.test.ts`, `test/recovery/{effects,faults,snapshot,gate-resume}.test.ts`, HOLDS repeated resume and export retry. The controller itself performs only workspace creation and packet export. Missing: a crash during `plan approve`. |
| NFR-05 | not verifiable here | Human timed readback. `test/demo/teammate.ts` is a scripted proxy. |
| NFR-06 | partial | No ANSI or box drawing in status and packet. Screen reader and keyboard readback on Windows is not verifiable here. |
| NFR-07 | partial | `test/store/state-dir.test.ts`, `test/packet/export.test.ts`, HOLDS other-project export and hostile project ids. Missing: no command removes one project's state or packets. The approval key lives outside the state dir under `<data root>/keys`, so removing a project by hand must also remove its key. |
| NFR-08 | partial | `test/cli/usage.test.ts`, `test/doctor/repairs.test.ts`, per-command error-shape assertions. Missing: the guided recovery exercise is human. D17 is fixed. |
| NFR-09 | not verifiable here | Timed fresh-user task. |

### Release gates

| Gate | Status | Evidence, or what is missing |
|---|---|---|
| 0 Integration feasibility | not verifiable here | Needs the real, pinned Claude Code and arcStack. |
| 1 Planning | partial | `test/plan/*`, `test/cli/{start,plan}.test.ts`. No end-to-end planner with real arcStack. |
| 2 Execution | partial | Controller tests with one feature-style fixture. Guided mode now produces evidence (D4 fixed). No fix, restructuring or multi-slice Product fixtures. |
| 3 Recovery | partial | Fault injection at the workspace, check, checker and packet boundaries, a torn log, gate resume after a crash (`test/recovery/gate-resume.test.ts`). Not injected: `plan approve`, key loss between approval and use. |
| 4 Boundary | not met | 92 attack tests held and all 23 first-pass defects are fixed. The second pass found 18 more (4 HIGH of which one is a documented design limit, 9 MEDIUM, 5 LOW), backed by 18 failing `DEFECT:` tests. N1 and N13 are fixable in code. N9, N10 and N8 need a sandbox or a key held outside the owner's process. |
| 5 Team readback | not verifiable here | Human. |
| 6 Distribution | not verifiable here | Clean Windows quickstart and owner approval of any public release. |

## Counts

Functional requirements AF-001..AF-036: covered 19 (AF-004, 005, 006, 007, 008, 009, 011, 012, 016, 018, 019, 020, 021, 025, 027, 030, 032, 033, 034), partial 16 (AF-001, 002, 003, 010, 013, 014, 015, 017, 022, 023, 024, 026, 028, 029, 031, 036), not covered 1 (AF-035), not verifiable here 0. Total 36. Change since the first pass: covered 17 to 19 (AF-030, AF-033), partial 18 to 16, not covered 1.

Non-functional NFR-01..NFR-09: covered 0, partial 6 (NFR-02, 03, 04, 06, 07, 08), not covered 0, not verifiable here 3 (NFR-01, 05, 09). Unchanged. NFR-03 is no longer "contradicted" by a known false-ready path in the common case, but N1 and N2 are.

Release gates 0-6: covered 0, partial 3 (1, 2, 3), not met 1 (4), not verifiable here 3 (0, 5, 6). Unchanged.

Defects: first pass 23 reported (D1a to D20), all 23 fixed, proven by 34 enforcing tests. Second pass 18 open (N1 to N18), proven by 18 `{ todo }` tests.
