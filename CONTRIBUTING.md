# Contributing to arcFactory

Thank you for looking. arcFactory is an **alpha** for the owner's own repositories; see the status banner in the [README](README.md). Small, well-tested changes are the easiest to review. For anything that changes what arcFactory claims, or touches approvals, the boundary or the run log, please open an issue first.

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), the same as the project. Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a vulnerability, do not open an issue: use the private route in [SECURITY.md](SECURITY.md).

## Setup

You need **Node >= 22.18** (it runs the TypeScript source directly; there is no build step) and **Git >= 2.30**.

```bash
git clone https://github.com/Excelevate-AI/arcFactory.git
cd arcFactory
npm install        # dev tools only: TypeScript and the Node types
npm run check      # npx tsc --noEmit, then the whole test suite
```

The suite takes several minutes. It creates real temporary Git repositories and real child processes, and it needs `git` on the path. CI sets a throwaway Git identity for them; if your machine has none, run once:

```bash
git config --global user.name "you" && git config --global user.email "you@example.invalid"
```

## The three test modes

A change is not done until the suite passes in all three. CI runs the first on Ubuntu and Windows and the second on Ubuntu; the third is yours to run, because it is the one that finds line-ending bugs.

1. **Default.** `npm test`
2. **SHA-256 repositories.** Git objects are 64 hex characters, which breaks anything that assumed 40.
   `GIT_DEFAULT_HASH=sha256 npm test` (PowerShell: `$env:GIT_DEFAULT_HASH = 'sha256'; npm test`)
3. **`autocrlf`.** A global Git configuration that converts line endings, as most Windows machines have. Put this in a file, for example `crlf.gitconfig`:

   ```ini
   [core]
   	autocrlf = true
   ```

   then `GIT_CONFIG_GLOBAL=/path/to/crlf.gitconfig npm test` (PowerShell: `$env:GIT_CONFIG_GLOBAL = 'C:\path\to\crlf.gitconfig'; npm test`).

Also run `npx tsc --noEmit` (it must be clean) and `node bin/arcfactory.mjs demo`, which must end `RESULT: PASS: all ... assertions held`. `node bin/arcfactory.mjs demo --open` also opens the factory-floor page it wrote; it never opens anything without `--open`.

## Conventions

- **Zero runtime dependencies.** `package.json` has only `devDependencies`. Do not add a package to the CLI; use `node:` built-ins.
- **Erasable TypeScript only.** Node strips types, so no `enum`, no `namespace`, no parameter properties. `tsconfig.json` enforces it (`erasableSyntaxOnly`).
- **Explicit `.ts` import extensions:** `import { x } from './x.ts'`, and `import type` for types.
- **Windows and POSIX both.** Build paths with `node:path`, never a hard-coded separator; expect CRLF; run child processes as an argument vector, never a shell string. A test that cannot run on Windows must skip with a reason, not be omitted.
- **Tests with `node:test`,** in `test/`, mirroring `src/`. Cross a module's public interface; use real temporary repositories and files. A fake is allowed only at a true external seam (the role runner, the CI provider) and must be labelled simulated.
- **Failures follow the five-line shape** (error, stage, work changed, candidate, next) through `reportFailure`, and a bad flag is a usage error with exit 3.
- **Read-only means read-only.** A command documented as read-only must create no directory, repair nothing and append no event, and a test must show it.
- **Update the evidence.** A new capability needs a row in [docs/TRACEABILITY.md](docs/TRACEABILITY.md) saying what is covered and what is not, and an entry in [CHANGELOG.md](CHANGELOG.md).

## Claims, clean-room work and secrets

- **No claim of Gate 4, safety, speed, quality or cost.** Gate 4 (the maker boundary) is not met, and ADR-004 limits use to the owner's own repositories. Do not write a sentence that implies otherwise, or that arcFactory saves time, tokens or money, unless a measurement in the repository supports it. `ready_for_owner_review` never means accepted, merged or deployed.
- **Our own words and code.** Contribute only work you wrote or that you have the right to license. Do not copy code, prompts, command names, documentation prose or figures from another project; ideas are free, text is not. State where a non-obvious idea came from in the pull request.
- **No secrets, ever.** No keys, tokens, `.env` files, real customer data or private repository content in code, tests, fixtures, issues or pull requests. Test credentials are obviously fake. If you paste a snag or a log, read it first; the redaction is best effort.

## The rule that must not bend

**Approvals must never be possible from a UI or a network path.** An approval is a named human running `arcfactory approve` (or the other signed commands) at a terminal, signed with a key kept outside the repository. The factory-floor page is read-only and its buttons only copy a command; the live view answers only `GET`; the lens MCP server has no path to project state. Do not add a control, endpoint, webhook or tool that approves, runs, merges, deploys or pushes on someone's behalf. A change that does will be declined, however convenient. If you think the rule should change, open an issue; the only door the project has named is hardware-key approvals, later and separately.

## Running the demo and the visual check

```bash
node bin/arcfactory.mjs demo           # synthetic, offline, writes only to a temporary directory
node bin/arcfactory.mjs demo --open    # also opens the floor page it wrote
```

`scripts/floor-visual-check.mjs` is an optional manual check of the factory floor in a browser you install yourself; it is not part of `npm test`.

## Pull requests

Keep one concern per pull request, describe what you ran (the three modes, `tsc`, the demo), and fill in the checklist in the template. A maintainer decides what merges; nothing in this repository publishes a release on its own (see [docs/RELEASING.md](docs/RELEASING.md)).
