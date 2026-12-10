---
name: arcfactory
description: Use when a repository is run through arcFactory, a local controller that takes an engineering goal to an exact, independently checked candidate. Covers surveying and enrolling an existing repository, reading arcfactory status, running one slice, and handing every owner decision back. Do not use it to approve, merge, push or deploy anything.
---
<!-- arcfactory:skill:managed v1 - written by "arcfactory skill install"; edit skills/arcfactory/SKILL.md in the arcFactory repository, because changes made here are overwritten -->

# arcFactory

arcFactory carries one slice of planned work at a time through an isolated maker, checks the controller observes itself, a fresh-context checker and a bounded repair loop. Its only completion label is `ready_for_owner_review`, which never means accepted, merged or deployed. The tool is alpha: use it on the owner's own repositories.

## When to use it

- The repository has `.arcfactory/project.json`, or the owner wants to start using arcFactory on an existing repository.
- The owner asks you to run, resume, check on or explain a slice.

## Adopting an existing repository

Each step says what it writes. Run them in order and show the owner the output of each.

1. `arcfactory survey [path]` reads the repository and writes nothing. It never executes anything from the repository. It lists what it found, what it proposes and what it could not determine.
2. `arcfactory enroll [path]` is a dry run: it prints the exact `.arcfactory/project.json` it would create. The proposed checks run the repository's own scripts on this machine, so the owner must read them. `--write` creates only that one file, needs `--arcstack-version`, refuses a dirty tree and never overwrites an existing recipe.
3. `arcfactory handbook [path]` previews a short marked block for AGENTS.md and CLAUDE.md. `--write` inserts only that block and leaves the rest of the file untouched.
4. `arcfactory init` creates the project's approval key. Only the owner needs to run it.
5. `arcfactory doctor` lists every prerequisite that is missing, with one repair each.

Nothing here commits. The owner commits the enrollment as a commit of its own.

## Planning and running

- `arcfactory start "<goal>" --done "<observable result>"` writes a brief proposal. It does not write a plan.
- Draft `docs/arcfactory/map.json`, then `arcfactory plan validate`. A Product-size plan needs the owner's signed approval before any maker starts.
- `arcfactory status` is the one-screen state: current slice, checks, what is waiting, the next action and the boundary line.
- `arcfactory run <sliceId>` runs one dependency-ready slice and asks for a typed `yes` (or `--yes-risk` when the owner has said so).

## Optional layers

- `arcfactory judge list|show` and `arcfactory keys status` are read-only; use them to explain state. `judge show` never prints test content, and you must never try to read the hidden suite directory.
- `arcfactory judge add` stores hidden tests from a file outside the repository. Only add what the owner gave you. `judge approve` and `keys select` need the owner at a terminal and a typed `yes`: never run them, hand the exact command to the owner.
- A `judge` check that is `could_not_check` is not a pass and not a failure of the code. Report the reason code and stop.
- `arcfactory attacks` is read-only and safe to run. It exits 0 only when all eleven attacks are `BLOCKED`; quote anything else exactly. A pass is a regression check on the guards, not a security guarantee.
- `arcfactory runner-profile docker|rooms` only prints or writes a profile. Do not build, pin or install one, and do not describe it as a boundary.

## Never

- Never approve or sign anything. `arcfactory approve` and `arcfactory plan approve` belong to the owner, who signs with a key you must not read or look for.
- Never push, merge, deploy or publish. Leave commits local.
- Never edit `.arcfactory/` or the arcFactory data directory by hand, and never run the maker, the checker or the checks around the controller.
- Never describe `ready_for_owner_review` as done, accepted or safe to merge.

## Stops

A waiting decision, a blocked check or an open gate is information, not an obstacle. Stop, quote the exact command arcFactory printed, and hand it to the owner. If something did not behave as documented, say what you ran, what you expected and what happened.

## Boundary honesty

arcFactory measures whether the configured maker runner is contained (`arcfactory boundary-check`); it does not sandbox you itself. A maker that runs with the owner's own permissions can read the approval key and push with its own git configuration. Treat the boundary as unverified unless `arcfactory status` shows a verified one for the runner in use. Nothing here is a claim of safety for client code or unattended runs.

More: `docs/QUICKSTART.md`, `docs/JUDGE.md`, `docs/SIGNING.md`, `docs/ATTACKS.md`, `docs/GATE0.md` and `README.md` in the arcFactory repository.
