# arcFactory synthetic demo

Run it with `arcfactory demo` (or `node bin/arcfactory.mjs demo`). It needs Node 22.18+ and Git, takes a few seconds, writes only into a temp directory, and prints that directory and the artifacts it left there.

**This is a demo. It is not evidence of a V1 release.** Gate 0 (the real Claude Code and arcStack pair) has not been run, and nothing here shows the Factory works with a real model.

## What it shows

It runs the real controller on a fictional repository it generates (a private-document citation endpoint with a tenant boundary; fictional teams, documents and tokens; one fake credential string that must never reach a packet) and walks through the four signature moments from the PRD:

1. **Orientation.** The approved fictional Product map and the next ready slice, shown by `renderStatus` before any run.
2. **Visible judgment.** A scripted maker writes a candidate with a seeded cross-tenant leak in the search path. The configured required checks pass it. The simulated checker reports the exact failed assertion and a reproduction. The controller repairs within the 3-attempt cap on a new candidate, and the receipts from the first candidate are stale. A second run shows the variant where the real configured test catches a leak in the direct read.
3. **Safe recovery.** The slice runs in a child process that is killed hard (exit 137) right after its first check receipt. The real `resumeRun` finishes the run: one worktree, one candidate per attempt, the receipt seen before the kill is reused, no duplicate effect.
4. **Portable understanding.** The proof packet is exported into the demo repo's `docs/arcfactory/proof/` and then read back by `verifyPacketFromRepoOnly(repoDir)`, which uses only the repo and the packet. It finds the decision, owner, candidate head, unchecked gaps and next owner, and re-runs one owner-configured check from the packet's reproduction command.

It also shows a blocked case (a missing test runner gives `blocked`, never green, and the packet names the check; a malformed role result blocks the stage) and that merge and deploy are never offered.

## What is simulated and what is observed

| Label in the output | Meaning |
|---|---|
| `[SIMULATED role output]` | Maker and checker outputs. They are scripted through the bridge's `scriptedRunner`. The finding text, its assertion and the maker's file contents are authored by the demo, not produced by a model. |
| `[SIMULATED demo harness]` | Things the demo harness does for you: generating the fictional repo, and approving the plan and the packet export as the fictional approver `demo-owner`. `demo-owner` is not a person and approves nothing real. |
| `[OBSERVED by controller]` | Real git SHAs and worktrees, real check processes run against real files, real receipts, readiness, policy decisions, recovery, status and packet. Where a line mixes the two (for example a candidate SHA whose content a simulated maker wrote), the line says so. |
| `[DEMO HARNESS CHECK]` | The demo's own pass or fail assertions over the records above. The demo exits 0 only if all of them hold. |

Everything the controller does with the simulated role outputs is real. Nothing simulated is called observed.

## What it does not prove

- That a real Claude Code and arcStack pair honours the bridge, role isolation or side-effect controls (Gate 0).
- That a real maker would write, or a real checker would find, anything like this.
- Behaviour on a real client repository, on Windows 11 (the demo is written to be path- and spawn-safe there, but this was not run there), or against a real CI provider.
- Team readback by an actual unfamiliar teammate. The readback here is a function, not a person, and measures no time or mistakes.
- Business acceptance, merge, deployment or any release. Those are human-only actions and the demo never offers them.

See [`docs/DEMO-VS-V1-GAP.md`](../docs/DEMO-VS-V1-GAP.md) for the full prepared-demo versus V1 matrix.
