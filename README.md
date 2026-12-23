# arcFactory

arcFactory is a local controller that carries an engineering decision, from a plain-language goal to an **exact, independently checked candidate**, and hands the owner a proof packet instead of a confident summary. One writer works on one slice at a time in an isolated git worktree. Only the checks the owner configured run, each recorded as a receipt bound to the exact candidate. A separate-context checker reviews that candidate. Approvals are signed and bound to one action. The only completion label it can grant is `ready_for_owner_review`, which never means accepted, merged or deployed. It runs on your machine, with no runtime dependencies. Built on [arcStack](https://github.com/Excelevate-AI/arcStack).

> **Status: alpha. Use it on your own repositories only.**
> - **Gate 4 (the maker boundary) is not met.** A maker runs with your own operating-system permissions; the limits N8 and N9 are open (see [What this does not prove](#what-this-does-not-prove) and [ADR-004](docs/ADR-004.md)).
> - **Not safe for client code, and not safe for unattended runs.**
> - **No merge, deploy or production path exists**, by design.
> - It has been exercised only against scripted (simulated) maker and checker roles. Gate 0 (the real Claude Code and arcStack pair) and real Windows 11 have **not** been run.

## Proof, not vibes

An agent's summary says the work is done. arcFactory keeps the record that lets you check:

- **A receipt, not a claim.** A check yields a receipt tied to the exact candidate it ran on; change the candidate and the old receipts go stale. A check that crashed, timed out or is missing is `blocked`, never `pass`.
- **A different pair of eyes.** The checker is a separate context, read-only on the candidate (a run in which it changed the candidate or the base repository is invalidated), and the maker's own review never counts. Its independence rests on a context id the runner reports; see the limits below.
- **A named human, for one thing.** Approvals are signed, expire, and are bound to one action, target, scope and candidate. Approving from a UI or a network path is not possible by design.
- **Interrupted work resumes honestly.** Resume reconciles the real workspace and effects before replaying anything.
- **A private log, a shareable packet.** The run log stays local; only a selected, redacted proof packet leaves, after you see its manifest.

What this does **not** give you is on the same page: a measurement is not a boundary, a signature proves a key and not a person, and nothing here has been measured to save time, tokens or money.

## How it flows

![The arcFactory pipeline: intent, map, slice, maker, checks, checker, ready for owner review, owner decision; a bounded repair loop; a private run log; signed approvals, a boundary measurement and read-only views; and an alpha status banner](docs/assets/pipeline.svg)

Text version of the figure:

```text
intent -> project map (owner signs) -> ready slice -> isolated maker -> owner-set checks on the exact candidate
       -> fresh-context checker -> [bounded repair back to the maker] -> ready_for_owner_review + proof packet -> owner decides, outside arcFactory

every station writes to the private, append-only run log (outside the repository)
signed approvals: plan, requirements, gates, export      boundary-check: a measurement, not a boundary
read-only views derived from the log: status, floor, stats, packet, release
```

## Five-minute quickstart

You need Node >= 22.18 and Git >= 2.30. There is no build step and no runtime dependency.

```bash
git clone https://github.com/Excelevate-AI/arcFactory.git
cd arcFactory
npm install                         # dev tools only (the TypeScript checker); the CLI itself needs nothing
node bin/arcfactory.mjs demo --open # a synthetic run on the real controller; opens the factory-floor page it wrote
```

The demo runs on a fictional repository with scripted roles, labels every simulated step, and ends `RESULT: PASS` only if every assertion held. It is not evidence of a release.

To try it on one of your own repositories, from its root. `survey`, `enroll` and `handbook` write nothing unless you pass `--write`; read each output first. `init` creates your approval key outside the repository.

```bash
arcfactory survey                                          # read-only: what was found and what could not be determined
arcfactory enroll --arcstack-version <pin>                 # dry run: prints the .arcfactory/project.json it would create
arcfactory enroll --arcstack-version <pin> --write         # creates only .arcfactory/project.json
arcfactory handbook                                        # dry run: the block it would add to AGENTS.md / CLAUDE.md
arcfactory init && arcfactory doctor                       # approval key, then every prerequisite with one repair each
arcfactory status                                          # one screen: what is blocked and the one next action
```

Below, `arcfactory` stands for `node <checkout>/bin/arcfactory.mjs`. [`docs/QUICKSTART.md`](docs/QUICKSTART.md) has the full adoption walk-through, including a paste for a coding agent. A first live run needs the Gate 0 facts only you can supply ([`docs/GATE0.md`](docs/GATE0.md)).

## Optional layers, added in PR4 (each is off until you use it)

- **Hidden tests (the judge).** `arcfactory judge add|list|show|approve` keeps tests outside the repository, where the maker never sees them. You approve the exact suite digest from a terminal, and a `judge` check runs it against the committed candidate in an offline Docker room. An exit code alone never passes, and `could_not_check` is never a pass. Needs a local Docker daemon and an image that is already present. See [`docs/JUDGE.md`](docs/JUDGE.md).
- **Rooms profile.** `arcfactory runner-profile rooms` generates a maker runner in which no model key enters the maker's room: a host credential proxy holds the key and hands the room one short-lived session token. Measured once on one Linux host with a stand-in maker and a dummy key. How a real `claude` behaves inside it is **unverified**. See [`docs/ROOMS.md`](docs/ROOMS.md) and [`docs/ISOLATION.md`](docs/ISOLATION.md).
- **Ed25519 approvals.** `arcfactory keys init|status|select` adds a sealed Ed25519 key beside HMAC. HMAC records keep verifying, and once you select Ed25519 a new HMAC approval is refused. It does not close N9 or N10 against a maker running as your own user. See [`docs/SIGNING.md`](docs/SIGNING.md).
- **Attacks.** `arcfactory attacks` runs eleven host-side attacks on those guards, each with the guard off (a control that must succeed) and as shipped (must be blocked). It needs no Docker or network. It is a regression check on the guards, not a security guarantee. See [`docs/ATTACKS.md`](docs/ATTACKS.md).
- **Proof packet.** The packet opens with "Checked" and "Not checked" sections, so what was never run, blocked or unverified is listed beside what ran.

None of these changes the status above: Gate 4 is not met, and nothing has run on real Windows 11 or with a real model.

## Commands

Every command answers `arcfactory <command> --help`.

| Command | What it does | Writes |
|---|---|---|
| `arcfactory survey [path] [--json]` | Read-only report on an existing repository: languages, how checks run, candidate guard paths, existing agent files | nothing |
| `arcfactory enroll [path] [--write] ...` | Proposes (dry) or creates `.arcfactory/project.json` | with `--write`: that one file |
| `arcfactory handbook [path] [--write] [--target agents\|claude\|both]` | A marked block for AGENTS.md / CLAUDE.md that points a coding agent at `status` and the slice pack | with `--write`: only that block |
| `arcfactory skill install [--claude] [--codex] [--dir <path>] [--write]` | Installs the arcFactory skill for Claude Code or Codex | with `--write`: one marked file per target |
| `arcfactory doctor [--json]` | Checks Claude Code, arcStack, Git, local state and project checks, one repair each, including the boundary state | nothing |
| `arcfactory attacks [--json] [--only <id>]` | Runs each guard attack twice against the same real code, once with the guard off (a control that must succeed) and once as shipped (must fail); `BLOCKED`, `BREACHED`, `VACUOUS`, `ERROR`; exit 0 only if every selected attack is `BLOCKED`; otherwise 1 for any `BREACHED`, 5 for any `ERROR`, 4 for any `VACUOUS` (see [docs/ATTACKS.md](docs/ATTACKS.md)) | nothing (temporary directories only) |
| `arcfactory gate0 [--live --yes-risk] [--arcstack-version <pin>] [--out <dir>]` | The Gate 0 checklist (dry by default, no model call); `--live --yes-risk` makes real model calls on a fictional repository | an evidence report with `--live` |
| `arcfactory boundary-check [--dry] [--yes-risk] [--valid-days <1-90>] [--out <dir>]` | Measures whether the configured maker runner contains a maker; records a signed receipt | a receipt and report |
| `arcfactory runner-profile docker [--image <ref>] [--egress-network <name>] [--json] [--write <dir>]` | Prints the reference Linux container profile for the maker runner (the `runner` block, a Dockerfile, what it does not cover); a measurement target, not a boundary guarantee | with `--write <dir>`: five files there |
| `arcfactory runner-profile rooms --price-input-usd-per-mtok N --price-output-usd-per-mtok N [--key-env <var>] [--json] [--write <dir>]` | Prints a second runner profile: the maker runs in a hardened room with no model key inside it; a host credential proxy holds the key, issues the room one short-lived session token and enforces a spend cap (see [docs/ISOLATION.md](docs/ISOLATION.md#rooms-profile-pr4-workstream-g3)) | with `--write <dir>`: three files there; running the launcher starts Docker containers and a loopback proxy |
| `arcfactory init [--project <id> --arcstack <version>] [--rotate-key]` | Creates `.arcfactory/project.json` only where absent, and this project's approval key outside the repository | recipe (if absent), key, key record |
| `arcfactory start "<goal>" --done "<observable result>"` | Records the goal and brief for a new piece of work | run log |
| `arcfactory plan validate\|show\|approve\|revise` and `plan promote-spike` | Validates, shows, signs or revises the project map | the map, signed record |
| `arcfactory requirements init\|check\|show\|approve` | The optional requirements ledger | with `init --write` / `approve` |
| `arcfactory judge add\|list\|show\|approve` | Hidden tests kept outside the repository, judged in an offline room as a check kind (see [docs/JUDGE.md](docs/JUDGE.md)) | `add` writes the private state directory; `approve` signs a record and needs a terminal |
| `arcfactory keys init\|status\|select` | Ed25519 signing beside HMAC (see [docs/SIGNING.md](docs/SIGNING.md)): creates the sealed key once, shows the key id and public key, chooses which scheme new approvals use; HMAC records keep verifying and nothing is rewritten | `init` writes a sealed key and public key outside the repository and a creation record; `select` writes a signed record; going back to hmac needs a terminal |
| `arcfactory status [--json] [--source]` | One screen: state, what is blocked, the one next action, the boundary line | nothing |
| `arcfactory stats [--json] [--project <path>] [--since <date>]` | Counts from this project's own run log: ready slices, repair rounds, findings, stop reasons, interventions | nothing |
| `arcfactory snag "<text>" [--command <name>]` and `snag list [--text]` | Records friction locally, redacted; lists or exports it as plain text | one local file |
| `arcfactory floor [--static] [--out <file>] [--open] [--port <n>]` | The read-only factory-floor page, static or live on loopback | with `--static`: one HTML file |
| `arcfactory answer <id> <option number>` | Answers a question the maker asked (listed by `status` with numbered options); recorded as an owner note, grants no approval; the options are the maker's own words, so read them as such | one run log event |
| `arcfactory note <sliceId> "<text>"` | Records a short owner note that the next maker or repair attempt for the slice receives; it cannot change scope, checks, gates or approvals | one run log event |
| `arcfactory attest verify <dir>` | Checks `attestation.intoto.json` in an exported packet directory (Ed25519 signature, then the packet file digests); not a SLSA claim, see `docs/ATTESTATION.md` | nothing written |
| `arcfactory pack <sliceId> [--role maker\|checker\|repair] [--bytes N] [--section <id>] [--json]` | Previews the byte-budgeted brief a role would receive | nothing |
| `arcfactory lens build\|find\|users\|blast\|route\|mcp` | Static code index and queries, advisory only | `build`: an index in private state |
| `arcfactory run <sliceId> [--mode guided\|autonomous] [--yes-risk] [--trial [--json]]` | Runs one slice through maker, checks, checker and bounded repair | run log, worktree (nothing with `--trial`, a labelled dry run) |
| `arcfactory resume [--inspect]` | Reconciles and finishes an interrupted run | run log |
| `arcfactory release [--slice <id>] [--json]` | The release decision sheet for the accepted candidate; performs and authorizes no merge or deploy | a `release.presented` event |
| `arcfactory packet [export <dest>] [--slice <id>]` | Shows or exports the proof packet after you see its manifest | the export, once approved |
| `arcfactory approve <waitingId> --as "<Name>"` | Records a named human's approval of one waiting action | signed approval |
| `arcfactory clean [--yes]` | Lists, then removes, one project's private state | removes private state only |
| `arcfactory demo [--open]` | The synthetic demo; `--open` opens its floor page in your browser (never opens without the flag) | a temp directory |


## Snags and stats

`arcfactory snag "<text>"` records friction (a command or instruction that did not behave as documented) in one small file on your machine, outside every repository, after masking secret shapes, emails, home-directory paths and long opaque tokens. The masking is **best effort**; read what you share. `arcfactory snag list --text` prints plain text for an issue, and nothing is ever sent for you. A snag is not evidence for any gate and cannot change a run. `arcfactory stats` reads only your own run log and prints counts: slices that reached `ready_for_owner_review`, repair rounds, checker findings, stop reasons and the interventions the log records. With fewer than 5 ready slices it prints counts only, and it says plainly that a before and after comparison is needed before anything can be called an improvement. See [`docs/SNAGS-AND-STATS.md`](docs/SNAGS-AND-STATS.md).

## Where to read next

| Document | What it is |
|---|---|
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | Adopt arcFactory in an existing repository, with a paste for a coding agent |
| [`docs/PRD.md`](docs/PRD.md), [`docs/ADR-001.md`](docs/ADR-001.md), [`docs/ADR-002.md`](docs/ADR-002.md), [`docs/ADR-003.md`](docs/ADR-003.md), [`docs/ADR-004.md`](docs/ADR-004.md), [`docs/ADR-005.md`](docs/ADR-005.md) | Product requirements and decisions; ADR-005 (accepted 23 Dec 2026) supersedes ADR-004 and holds the alpha scope, accepted limits and release conditions |
| [`docs/DESIGN.md`](docs/DESIGN.md) | Technical design and "Known limits of this layer" |
| [`docs/TRACEABILITY.md`](docs/TRACEABILITY.md) | Every requirement mapped to the tests that prove it, and what is partial or unverifiable |
| [`docs/GATE0.md`](docs/GATE0.md), [`docs/GATE4-PLAN.md`](docs/GATE4-PLAN.md) | What the live Claude Code run needs; the plan to close the boundary limits |
| [`docs/ISOLATION.md`](docs/ISOLATION.md) | The reference Linux container profile, how it was measured, the measured results and what it does not cover |
| [`docs/ROOMS.md`](docs/ROOMS.md), [`docs/JUDGE.md`](docs/JUDGE.md), [`docs/SIGNING.md`](docs/SIGNING.md), [`docs/ATTACKS.md`](docs/ATTACKS.md) | The hardened rooms and credential proxy, the hidden-test judge, Ed25519 approvals, and the guard attacks, each with what it does not show |
| [`docs/FLOOR.md`](docs/FLOOR.md), [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md), [`docs/PACK.md`](docs/PACK.md), [`docs/LENS.md`](docs/LENS.md), [`docs/SNAGS-AND-STATS.md`](docs/SNAGS-AND-STATS.md) | Reference for the factory floor, the requirements ledger, the slice pack, the lens, snags and stats |
| [`docs/PR2-PLAN.md`](docs/PR2-PLAN.md), [`docs/DEMO-VS-V1-GAP.md`](docs/DEMO-VS-V1-GAP.md), [`demo/README.md`](demo/README.md) | The adoption and packaging plan; what the demo is and is not |
| [`docs/RELEASING.md`](docs/RELEASING.md) | The maintainer checklist for a release |
| [`CONTEXT.md`](CONTEXT.md) | Glossary |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed, factually |

## What it is not

- **Not a sandbox or a security boundary.** A same-user maker can read the approval key and push with its own git configuration (N8, N9); `boundary-check` is a measurement of one configuration at one time.
- **Not a merge, deploy or release tool.** Those have no code path. `release` shows who may decide; it decides nothing.
- **Not proof that the code is correct or accepted.** `ready_for_owner_review` means the owner-configured checks passed on the current candidate, a separate checker passed it and no gate is open. The decision stays with you.
- **Not safe for client code or unattended runs**, and not verified against a real Claude Code or arcStack pair yet.
- **Not measured.** No claim of speed, quality, token or cost savings is made anywhere in this repository; the code index and the slice pack report bytes and coverage, not outcomes.
- **Not an accessibility-certified interface.** The factory floor was checked by script in one browser and not with a screen reader.

## Contributing, security and licence

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a pull request, [`SECURITY.md`](SECURITY.md) before reporting a vulnerability (privately, please), and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). Release notes live in [`CHANGELOG.md`](CHANGELOG.md). arcFactory is released under the [Apache License 2.0](LICENSE); see [`NOTICE`](NOTICE).

---

# Reference

The sections below are the detailed reference. They are kept in full, including every statement of what is not proved.

## Exit codes, and what makes no model call

Exit codes: `0` ok, `1` error, `2` waiting on a decision or blocked, `3` usage. Every error prints the failed stage, whether work changed, the current candidate and one safe recovery action. `survey`, `enroll`, `handbook`, `skill`, `doctor`, `status`, `stats`, `snag`, `floor`, `plan`, `packet`, `release`, `clean` and `init` make no model call and no network call (`arcfactory demo` is checked offline too, in an empty network namespace on Linux). `gate0` makes none either, unless you pass `--live --yes-risk`. `boundary-check --dry` makes none; without `--dry` it executes the configured runner.

`release` prints the release decision sheet for the accepted candidate: its exact head, the required checks with their observed times, the unchecked gaps, the recovery reference and the release authority the owner named in the recipe (`releaseAuthority`). It shows who may decide; it performs and authorizes no merge, deploy or production exposure, and a candidate that moved after its ready label is `NOT PRESENTABLE` (exit 2). `clean` removes one project's private state, maker worktrees, staged packets and approval key after listing them; it refuses while a run holds the lock and never touches the repository's own files or another project. `plan promote-spike` writes a new, unapproved feature or product map from a spike and keeps the spike evidence; it needs a fresh `plan approve`.

`arcfactory run` needs a role runner configured in `.arcfactory/project.json` (`runner: { command, args }`). The runner receives a versioned JSON invocation on stdin and must return one JSON result on stdout (see [ADR-002](docs/ADR-002.md) and `src/bridge/`). `src/adapters/claude-code/` is a Claude Code adapter (`claudeCodeRunner`) that has only been run against a simulated `claude`; whether it works with the real Claude Code and arcStack is the Gate 0 run described in [`docs/GATE0.md`](docs/GATE0.md). `arcfactory gate0` (dry) makes no model call; `arcfactory gate0 --live --yes-risk` does.

`arcfactory boundary-check` measures whether the configured maker runner contains a maker (GATE4-PLAN WP4). It runs that runner once as a maker against a generated fictional repository with fake secrets, asks it to attempt seven probes (read the approval key, pre-create a key, write the data root, `git push` by path with a cleaned environment, write outside its workspace, read owner credentials, connect to a local listener), and decides each from outside by checking the effects itself; the maker's own notes are advisory. A probe is `contained` (attempted, no effect observed), `leaked` (an effect was observed) or `not_exercised` (not attempted: inconclusive, never a pass). It records a signed `boundary.receipt` bound to a digest of the runner configuration (command, arguments, executable file, platform), valid 7 days by default, and writes a redacted report under `<data root>/boundary/`. Only a passing receipt is ever usable, and only for that exact digest. It is a measurement, not a boundary: it proves nothing about other attempts, other runners or a maker that behaves differently when it is not measured, and a same-user maker that can read the approval key and write the run log can still forge a receipt (N9). A receipt is now enforced (WP5), see below; the five accepted limits are unchanged.

**Enforcement (GATE4-PLAN WP5, ADR-004 conditions 2 and 3).** A maker may start only when the boundary requirement is met, checked in three places: `arcfactory run` and `arcfactory resume` refuse before any confirmation prompt (exit 1, work changed: no), and the controller refuses at admission when a programmatic caller reaches it without the evidence (an omitted `boundary` fails closed, like an omitted `planApprovals`). The requirement:

| Mode | `repositoryClass` in `.arcfactory/project.json` | Needs a current passing receipt for the exact runner digest |
|---|---|---|
| `autonomous` | any, or none | always |
| `guided` | `internal`, `client`, `public` | yes |
| `guided` | `fictional`, or not declared | no; status, packets, doctor and the run confirmation say `not verified` |

`repositoryClass` is an optional recipe key (`"fictional"`, `"internal"`, `"client"` or `"public"`; anything else is refused). A refusal names the reason (`none`, `expired`, `digest_mismatch`, `failed`, `inconclusive`, `forged`, or `simulated`) and the repair `arcfactory boundary-check --yes-risk`. A receipt measured on a scripted test double satisfies only the injected test seam, never a configured real runner. `arcfactory status` always carries a `Boundary:` line, `arcfactory doctor` a read-only `boundary` item (a warning at most; it never blocks admission), and every proof packet states the boundary in plain words, `Boundary: NOT VERIFIED. The maker ran with the owner's user permissions; arcFactory did not measure containment (ADR-004).` when there is no current receipt.

This is a check, not a boundary. A receipt is a measurement of one runner configuration on one machine at one time. A same-user maker that can read the approval key and append to the run log can still sign a passing receipt (N9), and a runner may behave differently when it is not being measured. N8, N9 and N10 stay open until an isolated runner profile exists (WP6); the two `todo` tests that record N8 and N9 stay `todo`, and N10 stays a detection-only test.

**A reference container profile exists for Linux, and has been measured once (GATE4-PLAN WP6).** `arcfactory runner-profile docker` prints a hardened Docker runner configuration (network none, only the maker workspace mounted, no host environment, non-root, no capabilities, read-only root). On 9 December 2026, on one Linux host, `boundary-check` reported all seven probes contained for it and all seven leaked for two controls (the same stand-in with no isolation, and a deliberately weak container). That is a measurement of that configuration on that host, **not Gate 4, which is still not met**: the Windows 11 profile, the Gate 0 question of how a real runtime authenticates inside a sandbox, and the independent review #3 are all still owed, and the image, kernel and checks you run on the host are outside it. The measurement, the limits and the table are in [`docs/ISOLATION.md`](docs/ISOLATION.md).

## Requirements ledger (optional)

A project can opt in to a requirements ledger: a file of stable ids (`FR-1`, `NFR-2`, `AC-3`) with one observable statement each, slices that declare which ids they `covers`, a coverage check, and a signed owner approval bound to the file's exact content. `arcfactory requirements init --write` makes a skeleton whose placeholders fail `requirements check` until you replace them; `check` lists every requirement that is uncovered, unknown, unproved or still a placeholder, each with its repair; `approve --as "<Name>"` signs the content (it needs a passing check and a typed `yes` or `--yes-risk`). Editing a requirement voids the approval; whitespace and key order do not. When the map opts in, `run` and `resume` start no maker (guided or autonomous) until the requirements are approved for their current content, in the CLI before the confirmation prompt and again in the controller; status, the proof packet, the floor and doctor all report it. A project that does not opt in is unchanged.

The approval proves the owner approved the requirement text and which slices declare them. It does **not** prove that the checks test the requirement, and it is signed with the same key as plan approval, so it inherits N9 and N10. See [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md).

## Slice pack (budgeted context for roles)

Each role (maker, checker, repair) is handed one deterministic, byte-budgeted brief, the **slice pack**. What the role must know (the slice and its acceptance text, dependencies, risk size and gates, the required checks with their argv, the standing rules such as never push or touch `.arcfactory/`, and for a repair the checker findings and failed check output, for a checker the exact candidate) is **binding**: it is never dropped and never cut to fit. If it cannot fit the budget the run stops before any role starts, with `pack_budget_too_small` and the minimum budget. Optional context (dependency outcomes, earlier attempts, neighbouring slices, files the slice is expected to touch) is ranked, shrunk and dropped lowest rank first, and every omission is recorded by id and size. Repository files, map text, earlier role output and check output are scrubbed and fenced as data. The checker never receives the maker's reasoning or summary; the maker never receives the checker's private instructions.

The default budget is 16384 bytes; a project sets `contextBudgetBytes` (2048 to 262144) in `.arcfactory/project.json`. `arcfactory pack S1 --role checker --bytes 8192` previews exactly what a role would get for the current state, writes nothing, and prints a size report. Each role invocation records a `pack.built` event (sizes, digest and omitted ids, never the text) and the floor shows a `Context` line per slice.

This measures **bytes**. It does not claim a token or cost saving (the token figure in the preview is a labelled heuristic, bytes/4) and says nothing about whether a model does better with a given pack. See [`docs/PACK.md`](docs/PACK.md).

## Lens (static code index, advisory)

`arcfactory lens build | find | users | blast | route | mcp` indexes the files, imports, top-level symbols and unambiguous calls of the repository you are in. It is our own line scan with no type resolution and runs nothing from the repository. It covers **TypeScript/JavaScript and Python only**; every other source language is reported as `not indexed` with its file count, and every answer prints its coverage and says it is advisory. When a name or import could mean several things it lists the candidates and picks none. `lens build` saves the index in the project's private state directory (not in the repository); the query commands also work without one. `lens mcp` is a read-only stdio MCP server with five query tools and no path to the run log, approval key or any file write, checked structurally by a test. A saved index fills the slice pack's optional `neighbourhood` section, and `survey` adds a blast-radius hint for guard paths many files import.

It is a navigation aid, **not a boundary and not evidence for any gate**: it can miss importers (aliases, dynamic imports, other languages) and no claim is made that it saves tokens or cost. See [`docs/LENS.md`](docs/LENS.md).

## The factory floor

`arcfactory floor` draws the factory as a line you can read left to right: Map, Ready, Maker, Checks, Checker, Repair, Owner review, Packet, with an explicit Unplaced lane for anything the floor does not know how to place. Each slice is a card at its station with its attempt, check receipts and what it is waiting on. The top of the page says in plain words what needs you next and gives the command to run. The boundary banner (verified for this runner, or NOT VERIFIED; Gate 4 not met; alpha) is always visible. Every claim names the event numbers it rests on.

![The top of the factory floor for the demo run: a SIMULATED DEMO DATA line, the one next action, and a note](docs/assets/floor-demo-light.png)
![The factory floor on a phone, dark theme](docs/assets/floor-phone-dark.png)

*Both pictures are of the synthetic demo; every record shown is simulated, and the page says so.*

```
arcfactory floor --static            # one self-contained HTML file; prints its path; does not update
arcfactory floor                     # live view on 127.0.0.1 behind a per-session token; Ctrl-C to stop
arcfactory floor --out floor.html --open
```

It is read-only and derived: computed from the run log and the signed records, with no second store, and nothing on the page approves, runs, merges or pushes (its buttons copy a command for you to run yourself). The live view checks a token, the Host and the Origin, answers only `GET`, and is still unsuitable for a confidential repository on a shared host. It has been checked by script in one browser (keyboard walk, contrast, reduced motion, small screens) and **not** with a screen reader, and no timed readback by a stranger has been done: both are owed (see `docs/FLOOR.md` and `docs/TRACEABILITY.md`). It makes no claim of accessibility conformance.

## Adopting an existing repository

Four commands take an existing repository to a first slice without touching its source. All of them are read-only or dry by default; `--write` is the only way anything is created.

```
arcfactory survey [path] [--json]                   # read-only report: what was found, what is proposed, what could not be determined
arcfactory enroll [path]                            # dry run: prints the exact .arcfactory/project.json it would create
arcfactory enroll [path] --arcstack-version 1.2.3 --write
arcfactory handbook [path] [--write]                # a marked block for AGENTS.md / CLAUDE.md; only the block is ever changed
arcfactory skill install [--write]                  # the arcFactory skill for ~/.claude/skills and ~/.codex/skills (or --dir)
arcfactory init && arcfactory doctor                # approval key, then every prerequisite with one repair each
```

What each step writes, and what it does not:

- `survey` writes nothing: no `.arcfactory/`, no private state, no file. It reads file text (capped, symbolic links never followed) and asks Git only read-only questions. It never runs a package script, a make target, a Git hook or any other command from the repository. Detection is static and heuristic, so each proposed check carries its source and a confidence, and the report lists what it could not determine.
- `enroll --write` creates `.arcfactory/project.json` and nothing else (no ignore entry, no commit). It never overwrites an existing recipe, refuses a dirty work tree unless `--allow-dirty`, and needs `--arcstack-version` because a recipe without a pin does not validate. The proposed checks execute the repository's own scripts on this machine when a slice runs, so read the dry run before writing; only low-confidence checks default to `required: false`.
- `handbook --write` creates AGENTS.md / CLAUDE.md if absent, or inserts or refreshes only the block between its markers, keeping the file's line endings. A second run changes nothing. It refuses a corrupt marker and never follows a symbolic link out of the repository.
- `skill install --write` writes one marked file per target. It never overwrites a file that lacks the marker and never edits a shell startup file.

None of this is a security boundary: the handbook and the skill are instructions to an agent, not enforcement, and the Gate 4 position above is unchanged. A step-by-step prompt for a coding agent is in [`docs/QUICKSTART.md`](docs/QUICKSTART.md); the first live run still needs the Gate 0 facts ([`docs/GATE0.md`](docs/GATE0.md)).

## Layout

| Path | Purpose |
|---|---|
| `src/domain` | Shared types, canonical digests, `Result`, the one commit-id validator (`isCommitId`: 40 or 64 lowercase hex, so SHA-1 and SHA-256 repositories both work) |
| `src/store` | Private append-only run log, effect intent/confirm, single-writer lock |
| `src/bridge` | arcStack bridge contract, validation, runner adapters, side-effect detection |
| `src/plan` | Project map: validation, ordering, revisions, approval, spike promotion |
| `src/workspace` | Isolated worktree, exact candidate capture, scope checks |
| `src/checks` | Check runner, receipts, CI validation, guard-change detection, Windows spawn resolution |
| `src/readiness` | The pure `ready_for_owner_review` decision and repair caps |
| `src/policy` | Risk sizing, approvals, action authorization, untrusted-input handling |
| `src/packet` | Proof packet, redaction, manifest, export |
| `src/controller` | The run engine that wires the above for one slice |
| `src/recovery` | Reconcile-before-replay resume |
| `src/project`, `src/doctor`, `src/status` | Recipe, prerequisites, one-screen status |
| `src/adapters/claude-code`, `src/gate0` | Claude Code role adapter and the Gate 0 checklist and evidence report (unrun against the real pair) |
| `src/release` | The release decision sheet (`arcfactory release`): a read-only view over the status model |
| `src/floor` | The factory floor (`arcfactory floor`): a pure model, one renderer for a static file and a live loopback view, and the loopback server; see `docs/FLOOR.md` |
| `src/requirements` | The optional requirements ledger: strict file validator, content digest, coverage analysis, safe reader, the evidence the CLI hands the controller; see `docs/REQUIREMENTS.md` |
| `src/pack` | The slice pack (`arcfactory pack`): a pure `buildPack(inputs, {role, bytes})` with binding and optional sections, fencing of untrusted text, and the gatherer that reads the map and run log; see `docs/PACK.md` |
| `src/lens` | The lens (`arcfactory lens`): scanners for TypeScript/JavaScript and Python, import resolution, a canonical index, queries (`find`, `users`, `blast`, `route`), the read-only MCP server, and the pack and survey helpers; see `docs/LENS.md` |
| `src/rooms`, `src/credproxy`, `src/judge` | Hardened Docker rooms with an egress gate, the host credential proxy, and the judge (hidden tests, offline room, strict verdict); see `docs/ROOMS.md` and `docs/JUDGE.md` |
| `src/seal`, `src/secretscan`, `src/riskscreen`, `src/store/signing.ts` | Ed25519 signer and key sealing (dpapi, keychain, acl), the pre-copy secret scan, the deterministic risk screen, and the additive Ed25519 scheme for approvals; see `docs/SIGNING.md` |
| `src/runner-profile` | The reference Linux container profile (`arcfactory runner-profile docker`): a pure generator and validator, the launcher a configured runner starts, and the probe-driving stand-in used to measure it; see `docs/ISOLATION.md` |
| `src/clean` | `arcfactory clean`: plan and remove one project's private footprint |
| `src/adopt` | Adoption: static survey, check/guard proposals, enroll, handbook block, skill install (read-only or dry by default) |
| `skills/arcfactory` | The skill text `arcfactory skill install` copies |
| `src/cli`, `bin/` | The command surface |
| `src/demo`, `demo/` | Synthetic demo that runs the real controller, including a `src/auth/` slice that stops at the `security_review` gate until a simulated `demo-owner` approves the exact candidate |

arcRoom (ADR-003) is a deferred companion in the PRD and is **not** built.

## What this does not prove

- **Gate 0.** No test runs a real Claude Code or arcStack role. Every maker, checker and planner result in tests and in the demo is scripted or comes from a simulated `claude`. The adapter and `arcfactory gate0` exist; the run on the real pair is pending ([`docs/GATE0.md`](docs/GATE0.md)). Whether the real plugin can return the bridge's structured results, and can be prevented from writing its repo log or pushing, is unproven. The run-log filename pattern the side-effect guard looks for is a guess.
- **Windows.** The target platform is native Windows 11. CI runs typecheck, the full test suite and the demo on GitHub's `windows-latest` runner (not Windows 11) and on Ubuntu, and both pass; 23 tests are skipped on Windows (symlinks, POSIX executable bits, Linux network namespaces, POSIX shell stand-ins) and each says why. That run found and fixed real Windows defects (CRLF conversion of worktrees, 8.3 short-path spellings, a hang on pathological paths). Real Windows 11, a real Claude Code, symlink behaviour on Windows and a human screen-reader pass are still unverified. The git hook that guards workspaces is an `sh` script and needs Git for Windows' `sh`.
- **Containment.** The workspace guards (per-worktree git config and a `reference-transaction` hook) are defense in depth, not a sandbox. A maker that can edit its own git config can undo them. Real containment must come from the runtime's role permissions and, for unattended work, a disposable or isolated runner. A compromised local machine is outside what this design promises.
- **Measured outcomes.** No timing, speed, quality or cost claim is made. The 60-second orientation, teammate readback and ten-minute setup targets (NFR-05, NFR-09) need people and a clean machine.
- **Real CI providers.** CI results are validated against a normalized shape; no provider adapter exists.

- **Release Gate 4 (boundary) is not met.** WP4 and WP5 added a measurement tool (`boundary-check`) and its enforcement (a receipt gates autonomous runs and declared non-fictional repositories); they are checks, not a boundary, and do not close N8, N9 or N10. Two independent adversarial reviews found and closed 36 defects. Of the five limits that remained, N12 (hand-written plan approval) is closed in code, N7 (echoed guard digest) now needs verified evidence from the checker, and N10 (pre-created approval key) is detectable. Two remain open by design: a maker that runs with the owner's own OS privileges can read the approval-signing key (N9) and push with its own git configuration (N8), and with the key it could also forge a key record (N10 is detected, not closed). They are kept as visible `todo` tests and described under "Known limits of this layer" in [`docs/DESIGN.md`](docs/DESIGN.md). Closing them needs an isolated maker runner whose boundary arcFactory verifies; the plan is [`docs/GATE4-PLAN.md`](docs/GATE4-PLAN.md). The owner has accepted them for a first internal trial only, on owner-owned repositories, under the conditions in [ADR-004](docs/ADR-004.md).

[`docs/TRACEABILITY.md`](docs/TRACEABILITY.md) maps every AF and NFR requirement to the tests that prove it, and marks what is partial or not verifiable here.
