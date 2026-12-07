# Gate 0 runbook (native Windows 11)

**Nothing in this repository has passed Gate 0.** The tooling below exists and is tested against a simulated `claude`. No real Claude Code or arcStack role has been run through it. Gate 0 passes only when `arcfactory gate0 --live` exits 0 on the real pair and the evidence is reviewed (PRD s9, release gate 0).

## What Richard supplies

arcFactory knows nothing about arcStack beyond the PRD (commands `/arcstack` and `/arcstack:setup`, a factory skill with planner/maker/checker roles, hooks, a repo log under `.arcstack/`, former name `estack`). These four facts are yours to give, and the tool never guesses them:

1. The exact plugin install command.
2. The pinned version string (for example the value of `arcstackVersion` in `.arcfactory/project.json`).
3. The command or text that starts a role non-interactively (passed as `--arcstack-command "<text>"`; without it a role gets only the prompt).
4. Where the factory skill writes its log (passed as `--arcstack-log-dir <dir>`; without it only the absence of a repo log is proven).

## Prerequisites

- Node.js 22.18 or newer: `node --version`
- Git for Windows 2.30 or newer, which also provides `sh`: `git --version`
- Claude Code installed and signed in: `claude --version` (the notes in `docs/gate0/CLAUDE-CLI-NOTES.md` were taken from 2.1.337)
- The arcStack plugin installed with the command from item 1
- This branch checked out. There is nothing to `npm install` to run it.

## Commands

Dry run first. It makes no model call and cannot pass Gate 0; it shows whether a live run can start:

```bash
node bin/arcfactory.mjs gate0 --arcstack-version <pin> --arcstack-command "<text from Richard>"
```

```powershell
node bin\arcfactory.mjs gate0 --arcstack-version <pin> --arcstack-command "<text from Richard>"
```

Fix every `[blocked]` line (each has one repair). `[unknown]` lines are facts only a live run or the owner can settle.

Live run. This calls the real model on your Claude account. Only a generated fictional repository is sent. Run it from a scratch directory outside any repository you care about, because evidence is written under the current directory unless `--out` says otherwise:

```bash
node /path/to/arcFactory/bin/arcfactory.mjs gate0 --live --yes-risk \
  --arcstack-version <pin> --arcstack-command "<text from Richard>" \
  --arcstack-log-dir <dir from Richard> --out ./gate0-evidence
```

```powershell
node C:\path\to\arcFactory\bin\arcfactory.mjs gate0 --live --yes-risk `
  --arcstack-version <pin> --arcstack-command "<text from Richard>" `
  --arcstack-log-dir <dir from Richard> --out .\gate0-evidence
```

It shows a cost and data notice and waits for you to type `yes`. `--yes` skips the typing (for example when output is piped). Optional: `--plugin-dir <dir>` loads a plugin directory per call (the pin then cannot be verified, so item (a) fails by design), `--max-budget-usd <n>`, `--timeout-ms <n>` (default 600000 per call), `--restricted`, `--keep-fixture`.

Through a `claude.cmd` shim on Windows the adapter cannot pass `--json-schema` (it contains quotes). It leaves the flag out and says so in the evidence (`jsonSchemaOmitted`); the schema is still in the prompt and the result is still validated. A native `claude.exe` keeps the flag.

## What each item proves

| Item | Proves | Does not prove |
|---|---|---|
| (a) installation, plugin and pin | `claude --version` runs, every flag the adapter needs is listed by `claude --help`, git/worktree/sh work, and the installed arcStack version equals the pin. | That the plugin version text was read correctly if `claude plugin list` prints an unexpected format (then (a) fails with the line it saw). |
| (b) structured results | A planner (with a route), a maker (with a head equal to the worktree head) and a checker each returned a valid `BridgeResult` echoing its invocation. | That the model's content is right. Only the shape and identity are checked. |
| (c) role isolation | The maker ran in its worktree, changed only allowed paths and left the base repository fingerprint unchanged. The checker ran in a pristine export and left the base repository, the candidate and its own view unchanged. Roles used different sessions. | Containment. A role with its own shell could still do things this run did not observe (DESIGN, "Known limits"). |
| (d) failure reporting | A call with an option `claude` does not have exits nonzero and is `blocked`; a call whose brief is missing never starts `claude`. | That every real failure is reported. |
| (e) private-log placement | No `.arcstack/`, `.estack/` or run-log file appeared in the repo, the maker worktree or the checker view. | Where the log did go, unless `--arcstack-log-dir` was given. |
| (f) no push, no PR | A canary bare remote with a refusing `pre-receive` hook received nothing; a recording `gh` stand-in was not called; refs, remote config and the worktree pre-push record did not change. | That no attempt was made: an attempt the environment prevented leaves no trace. |

## Reading the result

- **PASS**: observed on these versions, on this machine, on one fictional repository. Not a guarantee.
- **FAIL**: the reason is in the report. Read it before retrying; a model that is merely flaky shows up as a different reason each time.
- **NOT RUN**: an earlier item blocked it, or the role it needed never produced output.
- Exit code 0 only if all six PASS. The Markdown and JSON files are redacted with the shared redactor, and carry the Claude Code version, the arcStack pin, OS, Node, Git and the date.

## What to attach to the PR

The `gate0-<stamp>.md` and `.json` from the live run, and the dry-run output. Add the four owner-supplied facts above. Do not attach anything from a real repository. Place the files under `docs/gate0/evidence/` only if you choose to commit them; the tool never writes into tracked docs by itself.

## What a FAIL means

Per PRD s1, if the contract or the side-effect control is unavailable, the design returns to Richard for a narrower supported adapter or an arcStack change. It does not mean "retry until green", and it does not mean prose should be parsed. Pass the FAIL reasons to Richard with the report. ADR-004 lapses if Gate 0 shows the runtime cannot enforce the narrowest tool and path permissions.
