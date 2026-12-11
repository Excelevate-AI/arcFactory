# Quick start: adopt arcFactory in an existing repository

This is for the owner of a repository and the coding agent working for them. It covers the adoption steps only. Nothing in it changes the status of arcFactory: it is an alpha, it has run only against scripted (simulated) roles and local stand-ins, never a real model, and it is for your own repositories (see [ADR-004](ADR-004.md) and the README). Gate 4 is not met.

## Before you start

- Node >= 22.18 and Git >= 2.30 on the machine, and the arcFactory checkout (`npm install` is not needed to run it; it has no runtime dependencies). Below, `arcfactory` stands for `node <checkout>/bin/arcfactory.mjs`.
- A Git repository with a clean work tree. Enrolling should be a commit of its own.
- A first **live** run (a real maker and checker) additionally needs the Gate 0 facts that only the owner can supply: the plugin install command, the pinned arcStack version, the command that starts a role non-interactively, and where the factory skill writes its log. They are listed in [GATE0.md](GATE0.md); the tool never guesses them. You can survey, enroll, install the handbook and read `doctor` without them; `run` refuses until a runner is configured.

## One paste for a coding agent

Paste this to the agent, from the repository's root, after replacing the two values in angle brackets.

```text
You are adopting arcFactory in this repository for its owner. Work through these steps in order. After each step, show me the command output and stop if
anything is refused. Do not skip a refusal, edit around it or retry with different flags without asking me.

Rules for the whole task: never approve or sign anything, never push, merge or deploy, never edit .arcfactory/ or the arcFactory data directory by hand, and
never run a script from this repository to "find out" what it does. I will run the commands that need my decision.

1. Survey (read-only; writes nothing):
     arcfactory survey
   Summarise what was found, what is proposed and what "could NOT" be determined.

2. Enroll, dry run (writes nothing; prints the exact .arcfactory/project.json):
     arcfactory enroll --arcstack-version <pinned arcStack version> --class <fictional|internal|client|public>
   Read the proposed checks to me. They execute this repository's own scripts on this machine whenever a slice runs. Only low-confidence checks are optional by default.
   Ask me which checks to keep (--only, --exclude <id>) before going on.

3. Enroll, write (creates only .arcfactory/project.json; commits nothing):
     arcfactory enroll <the same flags> --write
   If it refuses (existing recipe, dirty tree), report the refusal and its "next:" line.

4. Handbook, dry then write (inserts only a marked block into AGENTS.md and CLAUDE.md; everything else in them is preserved):
     arcfactory handbook
     arcfactory handbook --write

5. Skill, dry then write (optional; one file per agent in ~/.claude/skills and ~/.codex/skills):
     arcfactory skill install
     arcfactory skill install --write

6. Tell me to commit the enrollment myself ("git add .arcfactory AGENTS.md CLAUDE.md && git commit"), then tell me to run:
     arcfactory init        (creates this project's approval key; I run it, not you)
     arcfactory doctor
   Report every [warn] and [blocked] item with its repair line.

7. First slice, only if doctor shows no blocked item and I say go:
     arcfactory start "<goal>" --done "<observable result>"
   then draft docs/arcfactory/map.json with one small slice, run "arcfactory plan validate", and give me the map to approve myself. When I have approved it:
     arcfactory run S1
   Report the result exactly as arcfactory prints it. "ready_for_owner_review" is not done, accepted or mergeable; the decision is mine.

8. If a command or an instruction in the docs did not behave as documented, record it, in your own words and without pasting secrets:
     arcfactory snag "<what you ran, what the docs said, what happened>" --command <name>
   Then tell me. Never send a snag anywhere; I will read "arcfactory snag list --text" and decide what to share.
```

## What each step writes

| Step | Writes | Does not |
|---|---|---|
| `survey` | nothing (no `.arcfactory/`, no private state, no file) | run any package script, make target, hook or other command from the repository; follow symbolic links; read remote URLs (only remote names) |
| `enroll` | nothing | |
| `enroll --write` | `.arcfactory/project.json` | overwrite an existing recipe, change a source/test/config file, add an ignore entry, stage or commit |
| `handbook` | nothing (prints a diff) | |
| `handbook --write` | creates `AGENTS.md` / `CLAUDE.md`, or changes only the block between `<!-- arcfactory:handbook:begin v1 -->` and `<!-- arcfactory:handbook:end -->` | touch other content, change line endings, follow a symbolic link out of the repository |
| `skill install` | nothing | |
| `skill install --write` | `<home>/.claude/skills/arcfactory/SKILL.md` and `<home>/.codex/skills/arcfactory/SKILL.md` (or `<dir>/arcfactory/SKILL.md`) | overwrite a file that lacks the arcFactory marker, edit a shell startup file |
| `init` | the project's approval key outside the repository, and a fingerprint record in the private run log | |
| `doctor` | nothing | |
| `snag "<text>"` | one redacted line in a small file under the arcFactory data directory (outside every repository, no recipe needed) | send anything anywhere, touch the run log, the approval key or any run state |
| `snag list [--text]`, `stats` | nothing (`stats` reads only this project's run log and creates no directory) | repair or append to the log |
| `demo --open` | a temporary directory, then opens the floor page it wrote in your default browser (only with the flag) | |

## Optional: hidden tests, Ed25519 keys and the attacks check

None of this is needed for a first slice. Each piece is off until you use it, and none of it changes the status: alpha, own repositories only, Gate 4 not met.

| Command | What it does | Needs |
|---|---|---|
| `arcfactory judge add <suiteId> --from <file.json> --regression` (or `--no-regression`) | Stores hidden tests outside the repository after a draft screen. The file must live outside the repository. | nothing else |
| `arcfactory judge approve <suiteId> --as "<Name>"` | You sign the exact suite digest. Needs a terminal and a typed `yes`. There is no flag that skips it, so an agent cannot do this step. | a terminal |
| a `judge` check in `.arcfactory/project.json`: `{ "id": "hidden", "kind": "judge", "judge": { "suiteId": "<id>" }, "timeoutMs": 60000, "required": true }` | Runs the approved suite in an offline room against the committed candidate. A required judge check that is `fail` or `could_not_check` blocks `ready_for_owner_review`. | a running Docker daemon and an image that is already local (`node:22-alpine` by default; arcFactory never pulls) |
| `arcfactory keys init`, then `arcfactory keys select ed25519` | Creates a sealed Ed25519 key once and makes it the scheme for new approvals. `keys status` shows where you stand. Going back to HMAC needs a terminal. | on Linux, `ARCFACTORY_KEY_MODE=acl` |
| `arcfactory runner-profile rooms --price-input-usd-per-mtok N --price-output-usd-per-mtok N` | Prints a maker runner profile in which no model key enters the room. Prices are required. | Docker; a real `claude` through it is unverified |
| `arcfactory attacks` | Runs the eleven guard attacks. Exit 0 only if every one is `BLOCKED`. | nothing |

A coding agent should not run `judge approve` or `keys select`; hand those to the owner like every other approval. The judge proves that you approved these exact hidden tests and that the candidate passed them in that room. It does not prove the tests are good. See [JUDGE.md](JUDGE.md), [SIGNING.md](SIGNING.md), [ROOMS.md](ROOMS.md) and [ATTACKS.md](ATTACKS.md).

## How far this goes, honestly

- Survey and enroll are static and heuristic. They read file names and text (capped) and propose; they do not know that a proposed check passes, that its dependencies are installed, or that it covers anything. Checks run in a clean export of the committed candidate, so dependencies installed only in your working copy are not there.
- The handbook and the skill are instructions to an agent. They are not enforcement and not a sandbox. Whether a maker is contained is a separate measurement (`arcfactory boundary-check`), and `arcfactory status` states it on every screen.
- The end-to-end adoption tests drive a first slice to `ready_for_owner_review` with a scripted, labelled-simulated role runner. No real model, Claude Code or arcStack role has run through it (Gate 0, [GATE0.md](GATE0.md)).
