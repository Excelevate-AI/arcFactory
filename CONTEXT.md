# arcFactory domain language

Glossary only. Behavior lives in `docs/PRD.md`; structure in `docs/DESIGN.md`.

**Project map**: The owner-approved outcome, acceptance IDs, risks and ordered slices for a project. A *proposal* until a named owner approves its exact revision. _Avoid_: plan file, roadmap.

**Plan revision**: A numbered version of the project map. Any change to outcome, acceptance, slices or gates creates a new revision and voids the earlier approval.

**Slice**: One session-sized unit of the map with a goal, dependencies, acceptance IDs and allowed scope. _Avoid_: ticket, task.

**Run**: The controller's private sequence of events for one slice. **Attempt**: one bounded try within a run.

**Candidate**: The exact code change for one attempt, identified by base and head Git revisions. Any change to head makes it a different candidate. _Avoid_: PR, patch, build.

**Maker**: The role that writes a candidate in an isolated worktree. **Checker**: A fresh-context role that reviews an exact candidate and cannot edit it. A maker's own review is never a checker result.

**Check**: An owner-configured command (never model-suggested). **Check receipt**: The controller-observed record of one check on one candidate. Only a receipt, or a validated CI result, counts as evidence.

**Check state**: One of `planned`, `pass`, `fail`, `blocked`, `stale`, `not_applicable`. Missing or unreadable evidence is `blocked`, never `pass`.

**Ready for owner review**: The only completion label the controller can grant: every required check passed on the current candidate, a separate-context checker completed, and no policy gate is open. It does not mean accepted, merged, deployed or live.

**Proof packet**: A generated, selected, shareable projection of validated records (Markdown plus JSON) with a source manifest. Never hand-maintained, never contains private traces.

**Run log**: The private append-only event record kept outside the maker's editable tree. **Effect**: an external write (file, branch, PR). An effect is *intended* before it is attempted and *confirmed* or *unknown* after.

**Approval**: A named human's permission for one action, one target, one scope and one exact candidate, with expiry. It is not business acceptance or release authority.

**Human-only action**: Merge, deploy, production exposure, payment, credential change, destructive action, external message. No mode or model can grant these.

**Mode**: *Guided* (owner answers at planned stops) or *Autonomous* (same permission ceiling, enforced caps, gated actions skipped). Same ceiling in both.

**Bridge**: The versioned machine-readable contract between the controller and a pinned arcStack role invocation. A missing, malformed or unsupported response blocks the stage; prose is never state.

**Gate 0**: The release gate proving the real Claude Code and arcStack pair can honour the bridge and its side-effect controls. Not satisfiable inside this repository alone.

**Demo vs V1**: A demo runs the real controller on labeled synthetic fixtures. Nothing simulated may be called observed.

**Snag**: A short note of friction (a command or instruction that did not behave as documented), redacted best-effort and stored on the owner's machine only, outside every repository. It is not part of the run log and is never evidence for any gate.
