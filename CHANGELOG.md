# Changelog

All notable changes are recorded here, in the style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This project does not claim semantic-versioning guarantees while it is an alpha.

**Nothing has been released.** At the time of writing package.json says 0.1.0, and the package is marked `private` so that an accidental `npm publish` fails; no version has been tagged, published or announced. Publishing is a maintainer action ([docs/RELEASING.md](docs/RELEASING.md)). Every entry below sits under *Unreleased* until a maintainer cuts a version. The status of the project does not change with packaging it: **alpha, your own repositories only, Gate 4 (the maker boundary) not met, not safe for client code or unattended runs, no merge or deploy path.**

## [Unreleased]

### Fixed: image pinning (review #3 L4)

- The rooms launcher refuses a room or gate image that is only a tag, and checks that docker reports the pinned id. The ids are in the runner digest, so a swapped image voids the boundary receipt. `runner-profile rooms --resolve-images` pins both from your local docker. Existing tag profiles must be regenerated and measured again; see `docs/ROOMS.md`.

### Added: spend cap (plan item 9)

- Run-level spend cap: optional `maxSpendUsd` in the project recipe stops a run before the next maker call once the recorded estimated spend reaches it. Bridge results may carry `usage`; the rooms launcher writes the proxy's meter into it (`source: proxy`), and a runner's own report is labelled `source: runner`. See `docs/ROOMS.md`.

### Added: signed attestation (plan item 15)

- With Ed25519 selected, `packet export` also writes `attestation.intoto.json`: an in-toto Statement v1 in a DSSE envelope signed with the project key, listed in the manifest. `arcfactory attest verify <dir>` checks it. It is not a SLSA claim and not Sigstore; see `docs/ATTESTATION.md`.

### Fixed: independent review #3, D1 to D5 (Gate 4 still not met)

- D1: the newest boundary receipt now decides by its signed `checkedAt`, not by log position, so an appended copy of an old passing receipt can no longer undo a later leak. On equal times a non-passing result wins.
- D2: an HMAC boundary receipt appended after the project selected Ed25519 is ignored (`scheme_downgrade`), as an HMAC approval already was. `docs/SIGNING.md` no longer lists this as open.
- D3: `applyRoomFiles` checks every parent directory with `lstat` and refuses to write or delete through a link.
- D4: `parseTar` checks directory collisions with a set instead of scanning every earlier entry, so a hostile archive can no longer stall the host. The re-check found the same class in a deep-path shape (each entry still cost depth squared: 480-deep paths took 3.5 ms an entry); paths are now walked once through a trie of segments (57 microseconds an entry), and an archive naming more than 150,000 distinct directories is refused so memory stays bounded.
- D5: new `runner-profile rooms --model <name>` (repeatable) makes the credential proxy refuse any model not listed, so the single price pair describes every call; cache-write tokens are priced at an upper-bound multiplier. Without `--model` the cap is still an estimate, and the run summary and generated text say so.
- L5: the proxy reads each request body in full, with a size cap (413) and a deadline (408), before the call joins the queue.
- L1, L2, L3, L6, L7: a test that fails on a dynamic import in the launcher closure, verdict ids checked against the approved suite, provider wording, a clear hard-link message, and removal of a copy a room made unreadable.
- L4: the doctor now says when the room image is a mutable tag. (Superseded below: the launcher now refuses a tag.)
- Not changed: a per-model price table (one price pair still covers all allowed models).

### Added: owner notes and trial mode (plan P1 #11 and #8)

- `arcfactory note <sliceId> "<text>"` records a short owner note that the next maker or repair attempt receives in the existing, fenced `notes` section of its pack. It is a new `owner.note` event in the private run log. It cannot change scope, checks, gates or approvals; the checker never sees it; it is not part of a proof packet.
- `arcfactory run <sliceId> --trial [--json]` is a dry run: it makes the checks `run` makes (open gate, requirements, context budget, boundary receipt, runner, dependencies), then prints what a real run would do or why it would be refused, labelled as a simulation. It launches no role or check, creates no worktree or state directory and writes no event. Exit 0: a real run would start. Exit 2: it would be refused. It does not record a trial anywhere; that is a deliberate first version and easy to change.
- The trial also checks the signed plan approval for product-size maps itself, because `run`'s own helper only refuses a map that carries an approval block and the controller refuses the rest.

### Added: architecture ratchet

- `test/architecture/layering.test.ts` turns the module edges in `docs/DESIGN.md` into a failing test: a new cross-module import must be added to the recorded list on purpose, `domain` and `lens` import no other module, and only `cli` and `demo` may import `cli`.

### Added: backlog work after PR4 (R3, A1, D1, P2, P3)

- CI: a `live-docker` job on Ubuntu pulls `node:22-alpine` and `node:22-bookworm`, runs the four live Docker test files and fails if any of their tests was skipped, left `todo` or cancelled, then runs `arcfactory attacks`. It measures the room driver on one GitHub-hosted Ubuntu runner and says nothing about Windows 11 or Gate 4. The job was added without a run: its first result will be on the next pull request.
- Attacks: mutation checks now cover all eleven attacks (new: A02, A09, A10, A11). The six reimplemented controls (A01, A02, A03, A04, A07, A11) are replaced by guard-off seams in the real code (an optional `guardOff` argument that only `arcfactory attacks` passes, default on); `src/attacks/controls.ts` is gone. A01, A02 and A11 now measure slightly less, because a seam can only switch off a check that exists (their "does not show" lines say what moved to the parser unit tests).
- `arcfactory attacks` exit codes are now separate: 1 BREACHED, 5 ERROR, 4 VACUOUS (BREACHED wins, then ERROR); 0 only when all are BLOCKED. This changes the old single code 1 for VACUOUS and ERROR.
- The floor shows "Checked" and "Not checked" per slice, as the packet does, with counts on the card and the lists in its disclosure.
- README, QUICKSTART and the arcFactory skill describe the judge, rooms, keys and attacks.

### Added: PR4, VeriFact folded in (G1 to G4)

- Library code ported from the author's own MIT project VeriFact (attribution in `NOTICE`): hardened Docker rooms with an egress gate (`src/rooms`), a host credential proxy with short-lived session tokens and a spend cap (`src/credproxy`), an Ed25519 signer with sealed keys (`src/seal`), a secret scan before copy-in (`src/secretscan`) and a deterministic risk screen (`src/riskscreen`).
- `arcfactory judge add|list|show|approve` and a `judge` check kind: hidden tests kept outside the repository, bound to an owner-signed approval and to the candidate head, suite digest and image id, judged in an offline room. An exit code alone never passes; `could_not_check` is never a pass (`docs/JUDGE.md`).
- `arcfactory runner-profile rooms`: a second runner profile in which no model key enters the maker's room. Measured once on one Linux host with a stand-in maker and a dummy key; how a real Claude runtime behaves with the session-token variables is unverified (Gate 0) (`docs/ISOLATION.md`).
- `arcfactory keys init|status|select`: an Ed25519 signing key sealed at rest, a public-key verifier and a key id on records, off until the owner selects it; HMAC records keep verifying; a new HMAC approval is refused after the opt-in. It does not close N9 or N10 (`docs/SIGNING.md`).
- Once Ed25519 is selected, removing its key files no longer lets approvals fall back to HMAC: signing refuses, later HMAC approvals stay ignored, and `keys status` and the doctor report blocked. Repair by restoring the key directory or running `arcfactory clean`; `keys init` is refused while blocked.
- `arcfactory attacks [--json] [--only <id>]`: eleven host-side attacks on the judge, credential-proxy, rooms, secret-scan and signing guards, each run twice against the same real code (guard off as a control, then as shipped). `BLOCKED`, `BREACHED`, `VACUOUS` and `ERROR`; the last two never pass. Five controls use a seam in the real code and six a labelled reimplementation. It is not a security guarantee and Gate 4 is not met (`docs/ATTACKS.md`).
- The proof packet opens with a "Checked" and a "Not checked" section after Status. A judge `could_not_check`, a blocked, stale or unrun check, a missing checker, an unmeasured boundary and unverified sources are listed as not checked. The schema string is unchanged.
- The floor shows the hidden-test judge verdict per slice (requirement ids and a fixed reason code only, never suite content), and a real judge pass is no longer drawn as stale there.
- Doctor lines for the rooms profile and the signing scheme.
- None of this changes the status: **Gate 4 is not met**; nothing was measured on Windows 11 or with a real model.

### Added: PR1, the V1 controller (merged as pull request #1)

- The verified engine: an isolated maker in a git worktree, owner-configured checks that yield receipts bound to the exact candidate, a fresh-context checker, bounded repair, readiness (`ready_for_owner_review` as the only completion label), signed approvals bound to one action, target, scope and candidate, and a private append-only run log with intent-before-effect records.
- Reconcile-before-replay resume, `arcfactory clean`, the proof packet (redacted, with a manifest, exported only after approval) and the release decision sheet.
- A bridge contract for role runners, a Claude Code adapter and the Gate 0 checklist (`arcfactory gate0`; the live run on the real pair has not been done).
- `arcfactory boundary-check` (a signed measurement of one runner configuration against seven probes) and its enforcement for autonomous runs and declared non-fictional repositories. These are checks, not a boundary: N8 and N9 remain open (ADR-004).
- Two independent adversarial reviews, which found and closed 36 defects; N12 closed in code, N7 strengthened, N10 made detectable.
- Support for SHA-256 Git repositories, Windows fixes found by `windows-latest` CI, and the offline synthetic `arcfactory demo`.
- CI on Ubuntu and Windows (typecheck, full suite, demo) and on Linux with SHA-256 repositories.

### Added: Gate 4 WP6, the reference Linux container profile

- `arcfactory runner-profile docker`: prints (and with `--write <dir>` writes five files for) a hardened Docker runner configuration, a launcher that mounts only the maker workspace, and a Dockerfile. It makes no model call and no network call and never runs docker. Documented, with the measured results and the limits, in `docs/ISOLATION.md`.
- Measured once with `boundary-check` on one Linux host (9 December 2026): the profile contained all seven probes; the same stand-in with no isolation, and a deliberately weak container, leaked all seven. This is a measurement of one configuration on one host, **not Gate 4, which is still not met**: the Windows 11 profile, the Gate 0 question of authenticating a real runtime inside a sandbox, and independent review #3 are owed, and the egress variant is unmeasured.

### Added: PR2 workstream A, adoption

- `survey` (read-only report on an existing repository), `enroll` (dry by default; `--write` creates only `.arcfactory/project.json`), `handbook` (a marked block for AGENTS.md / CLAUDE.md) and `skill install`, with `docs/QUICKSTART.md`.

### Added: PR2 workstream B, the factory floor

- `arcfactory floor`: a read-only picture derived from the run log, as a static HTML file or a live loopback view behind a per-session token with Host and Origin checks. It has no control that approves, runs, merges or pushes. Checked by script in one browser; not checked with a screen reader.

### Added: PR2 workstream C, the requirements ledger

- Opt-in requirements with stable ids, slice coverage, `plan validate` coverage checks and `requirements init|check|show|approve` with a signed approval bound to the file's content.

### Added: PR2 workstream D, the slice pack

- A deterministic, byte-budgeted brief for each role (`arcfactory pack` previews it) with binding sections that are never dropped, optional context ranked and shrunk, untrusted text fenced, and a `pack.built` event per role invocation. It reports bytes; it makes no claim about tokens, cost or model quality.

### Added: PR2 workstream E, the lens

- `arcfactory lens build|find|users|blast|route|mcp`: a static, advisory index for TypeScript/JavaScript and Python (other languages are shown as not indexed), a read-only MCP server with no path to project state, and hints for the slice pack and `survey`.

### Added: PR2 workstream F, snags, stats and open-source packaging

- `arcfactory snag` and `snag list [--text]`: friction recorded locally with a documented, best-effort redactor; no access to the run log or approval key; nothing sent anywhere.
- `arcfactory stats [--json] [--project <path>] [--since <date>]`: counts from the project's own run log only, counts-only below 5 ready slices, and no comparison claim.
- `arcfactory demo --open`: opens the factory-floor page the demo wrote, only when asked.
- Packaging: Apache-2.0 `LICENSE` and `NOTICE`, package metadata and a `files` allowlist, a rewritten README with an architecture figure, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue and pull-request templates, `docs/RELEASING.md`, and a manual draft-release workflow that builds the tarball and a SHA-256 checksum and creates a draft GitHub release; it never publishes to npm and never makes a release public.

### Changed

- `src/store/state-dir.ts` exposes `userDataRoot`, the arcFactory data directory, which the snag file uses; `projectStateDir` behaves as before.
- The browser launcher helper moved to `src/cli/browser.ts` so `floor --open` and `demo --open` share it.

### Still open

- Gate 4 is not met (N8, N9; N10 detected not closed). Gate 0 on the real Claude Code and arcStack pair, a real Windows 11 run, a screen-reader pass and timed readback by a person have not been done. Making the repository or a package public is a release in the sense of ADR-004 and needs that record to be decided again first.
