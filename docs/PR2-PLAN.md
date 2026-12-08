# PR2 plan: adoption, a visible factory floor, and a complete open-source kit

**Status (updated after workstream F):** workstreams A to F are built in code (A adoption, B factory floor, C requirements ledger, D slice pack, E lens, F snags, stats and open-source packaging); PR #1 is merged (`3c183a3`) and the PR2 work is not merged. **Gate 4 is still not met** and nothing here changes that: this plan adds the parts a verified engine lacks to be adopted, understood and shared. It does not weaken any rule of ADR-004. **Still owed:** a maintainer's decisions and actions (re-deciding ADR-004 before any public release, flipping `private`, publishing, switching on private vulnerability reporting, the first run of the draft-release workflow, which has only been structurally tested, never run); Windows CI confirmation for the F work; independent review of F; a timed readback and a screen-reader pass of the factory floor; and everything under "Unchanged and still owed (Gate 4)" below.

## Why this plan exists

A static study of a comparable open-source kit (read, never run) showed it is strong where arcFactory is weak and weak where arcFactory is strong:

| | Strong | Weak |
|---|---|---|
| **Them** | Drops into any repository; spec-first flow; budgeted context; code index; a calm read-only UI; measures its own friction | No containment, unsigned approvals, no independent checker, JS/TS/Python only |
| **arcFactory** | Contained and signed: isolated maker, checks on exact candidates, fresh checker, bounded repair, boundary receipts | Hard to adopt on an existing repo, thin context for the maker, no visual surface, not yet packaged for others |

The target is both: **everything they do for adoption and visibility, on top of everything we do for proof.** Positioning: *proof, not vibes.* They remember the work; we verify it.

## Clean-room rule

We take concepts, never text. No copied code, command names, prompt wording, document prose or figure. Each idea gets our own name and our own implementation, shaped by our event log and signed records. The README does not name the study (decided: no credit line needed).

| Concept (theirs, in plain words) | Ours |
|---|---|
| Read-only discovery of an existing repo | `arcfactory survey` |
| Create the harness without touching source | `arcfactory enroll` (dry by default; `--write`) |
| Write an agent-instruction block into AGENTS.md / CLAUDE.md | `arcfactory handbook` (our wording, dry by default) |
| Requirements with stable ids and approval | `arcfactory requirements check` / `approve` (signed, like plan approval) |
| Budgeted task packet | the **slice pack**, `arcfactory pack <slice> --bytes N` |
| Static code index, query, MCP | the **lens**: `arcfactory lens build / find / users / blast / route / mcp` |
| Friction reports | **snags**: `arcfactory snag "..."` |
| Session measurement | `arcfactory stats` (from our own event log, not transcripts) |
| Dashboard + live map | the **factory floor**: `arcfactory floor` |

## What PR2 builds (and what it deliberately leaves for later)

Six workstreams, in this order. Each is vertical-slice TDD, built by one subagent per workstream, verified by me (tsc, suite in default, SHA-256 and autocrlf modes, demo) before commit, with Windows CI confirmed.

### A. Adoption on any repository (`survey`, `enroll`, `handbook`, skill install)
- `survey` reads, never writes: language mix, how tests/lint/typecheck/build are run (package scripts, Makefile, CI files), candidate guard paths (auth, payments, migrations, secrets, infra), existing agent files, git cleanliness, hash format. It proposes a `.arcfactory/project.json` recipe and says what it could not detect.
- `enroll` shows the exact diff first; `--write` creates only `.arcfactory/` and a project-map seed. It never moves, reformats or deletes source, and refuses on a dirty tree unless told otherwise. It also runs the Gate 0 style dry checks so a new user sees every blocker with one repair.
- `handbook` renders a short marked block for AGENTS.md / CLAUDE.md that points a coding agent at `arcfactory status` and the slice pack, preserves existing content, and is idempotent. Dry by default.
- A skill/plugin installer for Claude Code and Codex, plus a one-paste quick start. Installation never edits shell startup files and never overwrites a foreign file.
- Done when: a fresh checkout of three differently shaped repositories (Node, Python, mixed) survey, enrol and run a first slice end to end with scripted roles, on Linux and Windows CI.

### B. Factory floor (the UI)
The user-visible centre of PR2. Principles, all ours to uphold:
1. **Derived, never authoritative.** Every pixel is computed from the event log and signed records. There is no second store.
2. **Read-only.** No approve, merge, run or push control exists in the page. Buttons copy the exact CLI command. This is a security property, not a style choice: an approval click would be a path around the signed ledger.
3. **The line is the picture.** A pipeline of stations (Map → Ready → Maker → Checks → Checker → Repair → Owner review → Packet). Each slice is a card at its station, showing attempt number, check receipts, and what it is waiting on. A new person reads the factory left to right.
4. **One next action.** The top of the page says, in plain words, what is blocked and the one thing to do, with the repair command.
5. **Honest boundary banner.** The boundary state (`verified for this runner`, or `NOT VERIFIED`) and Gate 4 status are always visible, never collapsed.
6. **Evidence before opinion.** Every claim links to its receipt or event number. Unverified or simulated facts are labelled, as in the demo.
7. **Progressive disclosure.** A slice opens to its attempts, receipts, findings and packet; nothing is loaded until asked.
8. **Accessible by default.** Skip link, keyboard-operable stations, visible focus, colour never the only signal, narrow-screen layout, state kept across refreshes, all project text escaped. The existing screen-reader item (NFR-06) gets a real check.
9. **Local and defended.** The live server binds loopback only and, unlike a plain loopback server, requires an unguessable per-session token and checks Host and Origin against DNS rebinding. It still says it is unsuitable for a shared host.
- Two forms: a static snapshot file, and a live loopback view that updates as the log changes.
- Done when: the demo run renders every station and state, an axe-style structural check and keyboard walk pass in CI, the page contains no mutating control (tested), and a stranger can say what is blocked from the first screen (timed readback with you, not claimed before).

### C. Requirements ledger
- Optional `requirements` file with stable `FR-`, `NFR-`, `AC-` style ids; slices declare what they cover; `plan validate` fails on an uncovered or unknown requirement; `requirements approve --as` writes a signed record bound to the file's digest; editing the file makes the approval stale, and a Product maker still needs plan approval too.
- Opt-in, so existing projects keep working. Done when: stale-on-edit, uncovered-requirement and forged-approval cases are red-then-green, mutation checked.

### D. Slice pack (budgeted context)
- Every maker and checker brief gets a deterministic byte budget; binding rules, guard paths and the acceptance text are never dropped, and a contract that cannot fit is an explicit error. Optional context is ranked and summarised with ids to expand. Reports its own size.
- Done when: budget, no-silent-drop, and determinism tests pass, and the controller uses the pack for real roles. No claim of token or cost savings without a measurement.

### E. Lens (code index)
- Static, dependency-free index: files, imports, top-level symbols, calls where one definition matches. Start with TypeScript/JavaScript (our own scan, honest about line-based limits) and Python; every other language shows an explicit "not indexed" line rather than an empty graph. Ambiguity is returned as candidates, never guessed. Answers are advisory and labelled so.
- `find`, `users`, `blast` (what imports this), `route` (how two files connect), `mcp` (read-only stdio server with no path to project state). Feeds scope notes into the slice pack and a blast-radius hint into guard-path suggestions in `survey`.
- Done when: determinism, incremental-equals-full, ambiguity, and read-only (no write path) tests pass; coverage limits are printed.

### F. Snags, stats and open-source packaging
- `snag` records friction (a command or instruction that did not behave as documented) as a local, redacted record in a small file outside every repository (a deliberate change from "event": it is not in the run log, which a snag must never be able to touch); `stats` reports from our log: slices ready for review, repair rounds, checker findings, human interventions per ready slice. Nothing is called an improvement without a before and after.
- Packaging: README rewritten around the pipeline and the proof story with an architecture figure and an honest status banner; LICENSE (your decision below); CONTRIBUTING, SECURITY, issue and PR templates, CHANGELOG; a demo with `--open`; a draft-release workflow with checksum. Publishing anywhere stays a maintainer action.

## Deliberately later (not in PR2)
Evaluated learning of rules (baseline/candidate, holdout), bounded autonomy grants for unattended runs, incident records and cleanup proposals, legacy-state migration, indexing beyond TS/JS/Python, a hosted control plane, browser-side actions, hardware-key approvals, more agent adapters, a marketing site, and transcript-based session audit. Each needs its own evidence before it earns a place.

## Unchanged and still owed (Gate 4)
PR2 does not close N8 and N9. Still required, in order: Gate 0 live run on Windows 11 (you), an isolation profile for the maker (WSL2 or Docker first, a low-privilege local account as fallback), a passing `boundary-check` on that profile, independent review #3, then ADR-005. Until then every README, floor banner and release note says: alpha, your own repositories only, not safe for client code or unattended runs.

## Decisions (settled 8 December 2026)
1. **Licence: Apache-2.0.** Applied in workstream F (LICENSE, NOTICE, package metadata).
2. **Name: arcFactory** for the product and the package.
3. **No credit line for the studied kit.** The work is clean-room (concepts only), so no attribution is required; the README will not name it.
4. **Approvals from the UI stay forbidden.** Revisit later only with hardware-key approvals.

## Order and exit
A → B → C → D → E → F. PR2 is ready when each workstream's "done when" holds, CI is green on both platforms, TRACEABILITY and the README say exactly what is and is not proved, and nothing claims Gate 4. I will not merge PR2 without your say-so.
