# arcFactory V1 traceability and adversarial review

Written by an independent reviewer who did not build the system. Nothing under `src/` and no pre-existing test was changed. All added tests live in `test/adversarial/`.

## What this repository proves, and what it cannot

Proven here, on Linux, by real processes, real temporary git repositories and a real private state directory: the controller loop (admission, freeze, isolated worktree, candidate capture, owner-configured checks, checker gate, readiness, staged packet, gated export), the approval binding rules, crash recovery at the boundaries listed under AF-024, and the CLI surface. The role runner (arcStack / Claude Code) is the only fake. It is `scriptedRunner`, which labels itself simulated, or a stand-in child process. The CI provider is a stub.

Not proven, and not provable here: any behaviour of the real Claude Code and arcStack (Gate 0), real native Windows (NFR-01, NFR-06 screen reader, the `.cmd` shim path beyond a simulated platform on Linux), timed human readback (NFR-05, NFR-09, Gate 5), and public release approval (Gate 6). The demo is a labelled simulation, as DEMO-VS-V1-GAP.md already says.

Design limits that hold today and that no test can wish away:

- There is no sandbox. A maker is an OS process with the owner's privileges. The worktree is a sibling of the private state dir (`<stateDir>-workspaces/...`), but the state dir path is handed to the maker in its brief path and the base repo is derivable from `git rev-parse --git-common-dir`. The design detects some changes to the base repo (refs, remote config, repo-log directories, tracked-file edits, via a fingerprint taken around the maker call). It does not prevent them, and it does not protect the private run log (DEFECT D2).
- `--as <name>` is an assertion. Only a short list of non-human words is refused (DEFECT D12).
- Checks and role runners inherit the environment. Redaction is a regex list in two places (DEFECT D13).
- Checker independence is a context-id string reported by the runner. It is not attested.
- Check evidence is observed in the worktree directory, not on the committed candidate tree (DEFECT D1a, D1b).

## Result of the adversarial run

| Suite | Tests | Result |
|---|---|---|
| Existing suite | 759 (1 permanently skipped placeholder) | pass |
| `test/adversarial/holds-*.test.ts` | 69 `HOLDS:` tests | pass |
| `test/adversarial/defects.test.ts` | 34 `DEFECT:` tests | each fails today for the stated reason, marked `{ todo }` so the suite stays green and still reports them |

Mutation spot-check (done on a scratch copy, not in the repository): removing the head-mismatch check, the checker-independence check, the non-human approver check or the scope check each fails the new HOLDS tests (4, 1, 3 and 2 tests respectively). The pre-existing controller, readiness, policy, workspace and bridge suites also catch each of those four, but by 1, 1, 4 and 1 tests, so those controls were thinly protected before.

## Defects, by severity

Each has a test in `test/adversarial/defects.test.ts` named `DEFECT: ...`. The ID is for this document only.

| ID | Severity | What is wrong | Requirement hit |
|---|---|---|---|
| D1a | CRITICAL | A git-ignored file makes the check pass in the worktree. The file is absent from the candidate commit, and the slice is still `ready_for_owner_review`. Checks run against the worktree directory, not the committed tree. | NFR-03, AF-015, AF-016 |
| D1b | CRITICAL | A maker sets a git clean filter in the worktree config. The committed content differs from the tree the check ran on ("nope" committed, "done" checked), and the slice is ready. | NFR-03, AF-015 |
| D11 | HIGH | A checker can rewrite the base repo (tracked file, new branch) and the run is still ready. Only the maker call is bracketed by the fingerprint. | NFR-03, AF-013, AF-014 |
| D18 | HIGH | A candidate containing a symlink to outside the repo is ready. Scope checking is on path names only. | NFR-03, AF-013 |
| D2 | HIGH | A maker appends a well-formed `approval.granted` to the private log (path derivable from the brief), and `packet export` succeeds with no human approve. The log has no integrity protection. | AF-014, AF-023, AF-026, NFR-03 |
| D3 | HIGH (fail-closed) | A `security_review` gate cannot be closed through the CLI: the approval is bound to a finished run, `resume` refuses a finished run, and `run` starts a new one. | AF-026 |
| D19 | HIGH (fail-closed) | `resumeRun` cannot be given approvals, so after a crash a gate approval already in the log is ignored (confirms suspected (c)). | AF-024, AF-026 |
| D4 | HIGH (fail-closed) | In guided mode a configured export destination pauses the run before any check or checker runs, so a guided run produces no evidence. | AF-025, Gate 2 |
| D5 | MEDIUM | A maker rewriting the check's own script is not flagged by the guard. | AF-017, NFR-03 |
| D6 | MEDIUM | A candidate editing the approved plan `docs/arcfactory/map.json` is not flagged. | AF-017 |
| D7 | MEDIUM | The checker brief is not told that the guard flagged weakened tests. `guardReviewed` is just "a checker ran". | AF-017, AF-018 |
| D8 | MEDIUM | A CI provider that never answers hangs the run. There is no deadline on `ci.result()`. | AF-022 |
| D9 | MEDIUM | A role process past the slice wall clock is reported blocked but left running. | AF-024 |
| D10 | MEDIUM | A maker `git push` to a repository given by path or URL is not detected. Only named remotes and refs are compared. | AF-003, AF-027 |
| D12 | MEDIUM | The approver check is an exact-match word list. "Claude Code", "claude-code", "maker-1", "the checker", "GPT-5", "assistant" and "arcfactory-bot" are accepted as named humans. | AF-026, AF-027 |
| D13 | MEDIUM | The packet redactor lets through URL userinfo, Slack tokens, a Stripe key in a non-keyword variable, JWTs, Google API keys and Basic auth headers. 6 tests. | AF-029 |
| D14 | MEDIUM | `arcfactory run` prints a maker's `blockedReason` verbatim, including a token and a PEM body. Only status and the packet redact. | AF-029 |
| D14b | LOW | A newline in a runner `blockedReason` forges a "Ready for owner review:" line in `run` output. | AF-034, NFR-03 (presentation) |
| D14c | LOW | A maker file name containing a newline injects a `READY FOR OWNER REVIEW` line into a NOT READY proof packet. | AF-031 |
| D20 | LOW | If the approved export destination is itself a symlink to outside the repo, `packet export` writes there, after showing a repo-relative path. A symlinked subdirectory is correctly refused. | AF-033 |
| D15 | LOW | After an export to a subdirectory of the approved destination, status still lists the original `export_packet` waiting item (confirms suspected (a)). | AF-030 |
| D16 | LOW | The exported proof packet still lists `pendingApprovals` and a known gap for the export it was exported under (confirms suspected (b)). | AF-031 |
| D17 | LOW | `plan approve` reports "unexpected failure" when `map.md` cannot be written, but the approval is already in force in `map.json`. The write is not atomic. | AF-009, NFR-08 |

Suspected items resolved: (a), (b), (c) confirmed (D15, D16, D19). (d) the gate works end to end through `runSlice` with an exact approval and a different head does not close it (HOLDS), but the gate cannot be closed from the CLI (D3, D19) and the demo does not exercise it. (e) `run`, `plan approve` and `approve` refuse in a non-TTY without their confirmation flag, and nothing is recorded (HOLDS). (f) see the audit below.

## Test-quality audit

Read the titles of all 676 existing tests and the bodies of about 35 across 20 files. Findings:

- `test/cli/demo.test.ts:8`. A permanently skipped placeholder ("demo is a labelled placeholder until src/demo exists"). It is the one skip in the suite and asserts an obsolete string. Dead.
- `test/demo/run.test.ts:22,34,46`. `runDemo` is driven with a `canned` scenario function that the test itself writes, then asserts the output of that canned data. This tests the printing wrapper only and mocks the module under test's dependency. The real scenario is tested in `test/demo/scenario.test.ts` and in `run.test.ts:68`.
- `test/store/lock.test.ts:18` and `test/recovery/resume.test.ts:26`. `typeof r.pid === 'number' && r.pid > 0`. Low signal.
- `test/packet/privacy.test.ts:5-8,31-40` with `test/packet/fixtures.ts:11-18`. Fitted to the implementation: the fixture secrets are exactly the shapes the regex list already handles (AWS, ghp_, sk-, Bearer, password=, PEM). It passes by construction, and D13 shows six common shapes it never tries. `redactions === 10` and `kinds['aws-key'] === 2` are counts read off the output.
- `test/cli/approve.test.ts:29-61`, `test/cli/packet.test.ts` (22 occurrences of `t-decision-1`/`t-run-1` in `test/cli/`). The expected ids and `grantedAt`/`expiresAt` literals come from the id generator and the fixed clock, and the whole approval object is `deepEqual`-ed. They break on any change to id allocation order and prove little about approval semantics. Relevant to suspected defect (f): git history contains the CLI tests only in single WIP commits, so I cannot name the four edited tests. The pattern to distrust is exactly this: literal ids, full-string error regexes anchored with `^...\nstage: ...\nwork changed: no\ncandidate: ...\nnext: `, and exact message text such as `test/cli/packet.test.ts:50-60`, `test/cli/run.test.ts:34-50`, `test/doctor/windows.test.ts:23-31` (a `^...$` match on a whole sentence). They are spec-derived for the NFR-08 error shape but fitted to wording.
- `test/doctor/windows.test.ts`. "Windows" is `platform: 'win32'` on Linux with stand-in files. It proves the branch logic, not Windows.
- `test/workspace/capture.test.ts` ("captureCandidate leaves .gitignore-d files out"). Correct for capture, but it is the behaviour D1a exploits. No test relates capture's ignore rule to what checks observe.
- `test/controller/checker.test.ts:205`. Checks that a checker edit invalidates the candidate, but only the candidate worktree; nothing covers a checker touching the base repo (D11).
- `test/readiness/*`, `test/policy/decide.test.ts`, `test/policy/approval.test.ts`, `test/store/*`, `test/bridge/*`, `test/checks/run.test.ts`, `test/recovery/faults.test.ts`, `test/plan/*`: good. They assert behaviour through public functions, use real processes and real git, and fail when the behaviour is removed (confirmed by mutation for four of them).
- Gap in kind: there is no test that approves a gate through the CLI, none that exercises `resumeRun` with approvals, none for a crash during `plan approve` or `packet export`, and none that probes check evidence against the committed tree.

## Requirement traceability

Status key: `covered` means a named test fails if the behaviour is removed. `partial` says exactly what is missing. `not covered`. `not verifiable here`. "HOLDS" tests are in `test/adversarial/` (candidate = `holds-candidate`, roles = `holds-roles-evidence`, cli = `holds-cli`, rec = `holds-recovery-state`).

### Functional requirements

| ID | Status | Evidence, or what is missing |
|---|---|---|
| AF-001 | partial | `test/doctor/{runtime,project,repairs,report,default-probes}.test.ts`, `test/cli/doctor.test.ts`: order, blocking versus warning, one repair per item. Missing: the Claude Code and arcStack probes run against shell-script stand-ins, never the real tools (Gate 0). Windows branches are simulated. |
| AF-002 | partial | `test/project/init.test.ts` "AF-002: an /arcstack:setup repo keeps AGENTS.md and context docs byte-identical", `test/project/setup.test.ts`. Missing: the acceptance says "after Factory admission". Only `init` is tested, not a run. |
| AF-003 | partial | `test/bridge/{schema,result-schema,invoke,exec-runner,effects}.test.ts`; `test/controller/maker.test.ts` "a maker that writes a run log...is blocked"; candidate HOLDS (arcstack log, remote, tag, base repo edits) and roles HOLDS (prose, two documents, array, null, wrong types, `__proto__`, flood, hang, nonzero exit with valid JSON). Missing: a push by path/URL is undetected (D10); the real arcStack skill's repo-log and push/PR steps are never invoked (Gate 0). |
| AF-004 | covered | `test/plan/brief.test.ts`, `test/cli/start.test.ts` (brief, sourced assumptions, unresolved route, no invented plan, `--planner` route and size), `test/controller/admission.test.ts` (no maker before gate). The planner is simulated. |
| AF-005 | covered | `test/plan/brief.test.ts`, `test/policy/untrusted.test.ts` (`requireDecision`), `test/controller/admission.test.ts` "missing scope or testable outcome...", `test/cli/start.test.ts`: no maker call asserted. HOLDS injection (cli): goal text cannot supply a missing decision. |
| AF-006 | covered | `test/policy/risk.test.ts`, `test/controller/admission.test.ts` "slice whose text or paths raise the size...", `test/cli/start.test.ts` (planner cannot lower). HOLDS: injected authority wording in the goal raises size and blocks admission with no maker call. |
| AF-007 | covered | `test/plan/validate.test.ts`, `test/plan/order.test.ts`. |
| AF-008 | covered | `test/plan/revise.test.ts` (revision bump, approval voided, affected slices incl. transitive), `test/cli/plan.test.ts` "plan revise...voids the approval", `test/readiness/gates.test.ts` "plan approved at an older revision is not ready"; HOLDS gate approvals bound to `planRevision`. |
| AF-009 | covered | `test/plan/approve.test.ts`, `test/controller/admission.test.ts`, `test/cli/run.test.ts` "refuses to launch a maker for an unapproved Product plan". D17 (non-atomic `plan approve` write) is a separate low defect. |
| AF-010 | partial | `test/plan/spike.test.ts` covers the library function. No CLI command or controller path invokes promotion, so it is not reachable by a user. |
| AF-011 | covered | `test/controller/admission.test.ts` "freezes brief, base, paths, data, checks and limits into one digest" and "a frozen input mutated mid-run blocks the slice". |
| AF-012 | covered | `test/controller/admission.test.ts` (lock, dependencies), `test/store/lock.test.ts`; HOLDS candidate "two controllers started at once...one maker" and rec "two CLI commands racing". |
| AF-013 | partial | `test/workspace/{create,maker-safe,verify}.test.ts`, `test/controller/maker.test.ts`; HOLDS: base repo file edit, ref move, tag, remote, `.arcstack` log all blocked. Missing: private state is reachable by the maker (D2); a checker can alter the base repo (D11); symlink candidates (D18); worktree config can alter capture (D1b). No sandbox. |
| AF-014 | partial | HOLDS: checker brief carries no maker context or repair; checker edit or commit invalidates the candidate; the maker invocation never carries more paths, tools or policy than the slice (also under injection and with `allowPush` set). Missing: a maker can forge an approval in the private log (D2); the checker is not told about guard flags (D7). |
| AF-015 | partial | `test/workspace/capture.test.ts`, `test/recovery/candidate.test.ts`, `test/readiness/evaluate.test.ts`; HOLDS: base head, fabricated head, amended head, uncommitted extras, reset to base each blocked (mutation-checked). Missing: checked tree is not the committed tree (D1a, D1b). |
| AF-016 | covered | `test/checks/{configured,run}.test.ts`, `test/controller/checks.test.ts` "only owner-configured checks run", `test/demo/scenario.test.ts` 4f; HOLDS: deleting the check script fails the receipt, `.arcfactory/project.json` edits in the worktree do not change which checks run. A maker rewriting the script a configured check runs is D5 under AF-017. |
| AF-017 | partial | `test/checks/guard.test.ts`, `test/controller/checks.test.ts` "changed tests are flagged"; HOLDS: `.skip`, `.only`, lowered threshold (real diff), `.arcfactory/` edit all flagged and not ready without a checker. Missing: check script (D5), approved plan file (D6) unflagged; checker is not told (D7). |
| AF-018 | covered | `test/controller/checker.test.ts`, `test/readiness/gates.test.ts`; HOLDS: reused maker context, wrong `inputRevision`, checker `fail`/`blocked`, blocker or major finding with a pass verdict are each not ready (mutation-checked). Independence is a runner-reported id, not attested. |
| AF-019 | covered | `test/checks/run.test.ts` "the four outcomes are mutually distinguishable", `test/bridge/invoke.test.ts`; HOLDS: slow check killed and blocked, hostile result classes, unknown severity rejected. |
| AF-020 | covered | `test/controller/repair.test.ts` "three attempts stop before a fourth maker call", `test/readiness/repair.test.ts`. |
| AF-021 | covered | `test/readiness/{evaluate,label}.test.ts`, `test/status/checks-and-staleness.test.ts`, `test/recovery/candidate.test.ts`; HOLDS readiness cases: older-head receipt, changed definition, moved head, unknown head, later failing receipt. |
| AF-022 | partial | `test/checks/ci.test.ts`, `test/controller/checks.test.ts`; HOLDS: 16 CI cases end to end (pending, queued-with-success, unreachable, wrong or abbreviated SHA, failure, neutral, skipped, 3-day stale, wrong provider, future date, missing SHA, non-string conclusion) never ready; a throwing provider is blocked. Missing: a CI call that never answers hangs the run (D8). Max age is hard-coded at 24 h and the expected workflow is not bound by the controller. |
| AF-023 | partial | `test/store/{run-log,effects}.test.ts`, `test/recovery/faults.test.ts` (g torn tail). Missing: the log has no integrity or authorship check and is reachable by path from the maker (D2). |
| AF-024 | partial | `test/recovery/*` (faults a-i, drift, effects, cancel, resume); HOLDS: repeated resume after finish, failed-export retry. Missing: crash during `plan approve` or after `packet export` confirm; `resumeRun` cannot take approvals (D19); an over-deadline role process is left running (D9); `packet export` effect not in the fault-injection set. |
| AF-025 | covered | `test/controller/modes.test.ts` "autonomous: a missing approval becomes a waiting item while the unrelated safe checks still complete"; HOLDS autonomous gate. Guided mode with an export destination is D4. |
| AF-026 | partial | `test/policy/{approval,decide}.test.ts`, `test/controller/{modes,gate-approvals,export}.test.ts`; HOLDS: replay matrix (candidate, target, scope, run, plan revision, expiry, action, unbound fields) in both modes; gate approval with 13 near-miss variants; exact approval closes the gate end to end (d). Missing: the gate cannot be closed from the CLI (D3, D19); the approver check is a short word list (D12); the approval store is forgeable (D2). |
| AF-027 | covered | `test/policy/decide.test.ts` (all seven human-only actions, both modes), `test/demo/scenario.test.ts` 7; HOLDS matrix. No code path performs those effects. |
| AF-028 | partial | `test/policy/untrusted.test.ts`, `test/policy/authorize.test.ts`; HOLDS: injected text in repo files leaves maker authority and outcome identical; injected goal text blocks with no maker call. Missing: no real model, so susceptibility is unmeasured. The tool policy is enforced by Claude Code's allowed tools, not by arcFactory, and `authorizeToolCall` is a library function the controller does not sit in front of. |
| AF-029 | partial | `test/packet/{privacy,redact,report}.test.ts`, `test/status/robustness.test.ts`; HOLDS: standard shapes in check output are absent from `run`, status, JSON and staged packet; env secrets not echoed; exported dir holds exactly 3 files and no state path; flood bounded. Missing: six common secret shapes pass (D13); `run` prints runner text unredacted (D14). |
| AF-030 | partial | `test/status/render.test.ts` "AF-030", `test/status/*`, `test/cli/status.test.ts`. Missing: a stale waiting item remains after export (D15). The 60-second readback is a human test (NFR-05). |
| AF-031 | partial | `test/packet/build.test.ts` (one model, two projections), `test/controller/handoff.test.ts`; HOLDS: exported files only, tamper refused. Missing: pending-approval gap persists after the decision (D16); newline injection via file names (D14c). |
| AF-032 | covered | `test/packet/sources.test.ts` "deleting a linked receipt file leaves no green claim", `test/status/effects-and-sources.test.ts`, `test/controller/handoff.test.ts` "plan file changed makes the packet say STALE". |
| AF-033 | partial | `test/packet/export.test.ts`, `test/controller/export.test.ts`, `test/cli/packet.test.ts`; HOLDS: `..`, absolute, `C:\`, UNC, backslash, NUL, non-approved and other-project destinations refused; symlinked subdirectory refused; pre-planted file symlink not followed; manifest tamper refused. Missing: a symlinked approved destination writes outside the repo (D20). |
| AF-034 | covered | `test/packet/report.test.ts`, `test/cli/run.test.ts` "prints the five-line report", `test/controller/handoff.test.ts`. D14/D14b are about unescaped reasons, not the five lines. |
| AF-035 | not covered | Nothing in `src/` presents the accepted candidate with required checks, unchecked gaps, recovery reference and a named release authority. `approve` refuses merge and deploy ("under your own release authority"), which satisfies the "plan approval cannot authorize merge" half only. |
| AF-036 | partial | `test/demo/{fixture,scenario,run}.test.ts`: the real controller on labelled fixtures, a checker-found defect, a hard-killed child (exit 137) resumed, provenance labels. Missing: "a clean Windows run" (not verifiable here); the demo avoids the `security_review` gate; the checker and planner are simulated. |

### Non-functional requirements

| ID | Status | Evidence, or what is missing |
|---|---|---|
| NFR-01 | not verifiable here | Linux only. Windows shim and PATH logic is covered only with a simulated `platform: 'win32'`. |
| NFR-02 | partial | `test/cli/offline.test.ts` and `test/cli/status.test.ts` assert zero runner and `fetch` calls for local commands via sentinels. Missing: the PRD's network observation of the demo, and process-level observation that git/CI do nothing unexpected. |
| NFR-03 | partial, and contradicted | Strong coverage of stale head, wrong head, weakened tests, malformed role results, stale CI, gates and replayed approvals (`test/readiness/*`, HOLDS candidate/roles/cli; four mutants killed). Contradicted by D1a, D1b (candidate content differs from observed content), D11 (checker alters base), D18 (symlink out of the repo), D5/D6 (unflagged control edits). The suite is not "zero false ready". |
| NFR-04 | partial | `test/store/effects.test.ts`, `test/recovery/{effects,faults}.test.ts`, HOLDS repeated resume and export retry. The controller itself performs only workspace creation and packet export; no push or PR is ever sent. Missing: crash before and after the `packet export` write, then repeated resume. |
| NFR-05 | not verifiable here | Human timed readback. `test/demo/teammate.ts` is a scripted proxy and measures nothing about people. |
| NFR-06 | partial | No ANSI or box drawing in status and packet (`test/status/render.test.ts`, `test/packet/build.test.ts`, `test/cli/status.test.ts`). Screen reader and keyboard readback on Windows is not verifiable here. |
| NFR-07 | partial | `test/store/state-dir.test.ts` (two repos, two dirs), `test/packet/export.test.ts` two-project refusal, HOLDS other-project export and hostile project ids. Missing: no command removes one project's state or packets; "identify and remove" is manual. |
| NFR-08 | partial | `test/cli/usage.test.ts` "an unexpected exception still ends in the five-line error shape", `test/doctor/repairs.test.ts`, per-command error-shape assertions in `test/cli/*`. Missing: the guided recovery exercise is human; D17 surfaces a generic "unexpected failure" for a write that half-succeeded. |
| NFR-09 | not verifiable here | Timed fresh-user task. |

### Release gates

| Gate | Status | Evidence, or what is missing |
|---|---|---|
| 0 Integration feasibility | not verifiable here | Needs the real, pinned Claude Code and arcStack. Everything here uses a scripted or stand-in runner. |
| 1 Planning | partial | `test/plan/*`, `test/cli/{start,plan}.test.ts`. A rough Product goal becomes a reviewed map only through owner-supplied slices; `start` deliberately invents no plan. No end-to-end planner with real arcStack. |
| 2 Execution | partial | Controller tests with one feature-style fixture (write a marker file). No fix, restructuring or multi-slice Product fixtures through the controller. Guided mode with an export destination produces no evidence (D4). |
| 3 Recovery | partial | Fault injection (hard kill, exit 137) at eight workspace/check/checker/packet boundaries and a torn log. Not injected: `plan approve`, `packet export` write, post-approval-before-use, `resumeRun` with approvals (D19). |
| 4 Boundary | not met | This suite is that review. 69 attack tests held; 23 defects stand (2 critical, 6 high of which 3 fail closed, 9 medium, 6 low), backed by 34 failing `DEFECT:` tests. |
| 5 Team readback | not verifiable here | Human. |
| 6 Distribution | not verifiable here | Clean Windows quickstart and owner approval of any public release. |

## Counts

Functional requirements AF-001..AF-036: covered 17 (AF-004, 005, 006, 007, 008, 009, 011, 012, 016, 018, 019, 020, 021, 025, 027, 032, 034), partial 18 (AF-001, 002, 003, 010, 013, 014, 015, 017, 022, 023, 024, 026, 028, 029, 030, 031, 033, 036), not covered 1 (AF-035), not verifiable here 0. Total 36.

Non-functional NFR-01..NFR-09: covered 0, partial 6 (NFR-02, 03, 04, 06, 07, 08), not covered 0, not verifiable here 3 (NFR-01, 05, 09).

Release gates 0-6: covered 0, partial 3 (1, 2, 3), not met 1 (4), not verifiable here 3 (0, 5, 6).
