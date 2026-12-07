# arcFactory V1 technical design

Companion to `PRD.md` and ADR-001..003. Language per `/CONTEXT.md`. Vocabulary (module, interface, seam, adapter, depth) per the codebase-design skill.

## Stack
Node >= 22.18 running TypeScript source directly (erasable syntax only), `node:test`, no runtime dependencies. Git and project checks run through `execFile` (no shell strings). Works on native Windows 11 and POSIX; paths always built with `node:path`, never hard-coded separators.

## Shape
One deep module per concern, each with a small interface and its own directory. Modules depend on `src/domain/`; the only other edges are the ones listed below (checked against the imports in `src/`). The controller is the single integrator of the run engine.

```
domain  (types, digest, result)       shared vocabulary, incl. the RunEvent data contract and StopReason
store   (run log, effects, lock)      ADR-001  AF-023
bridge  (arcStack contract)           ADR-002  AF-003       also imports checks/spawn.ts (resolveSpawn)
plan    (project map)                 AF-004,007,008,009,010
workspace (git worktree, candidate)   AF-013,015
checks  (runner, receipts, CI, spawn) AF-016,017,019,021,022
readiness (ready_for_owner_review)    AF-015,018,019,021
policy  (approval, scope, risk)       AF-005,006,026,027,028
packet  (proof packet, export)        AF-029,031,032,033,034
project (recipe load/validate/init)   AF-001,016              domain only
controller (run engine)               AF-011,012,014,018-020,025,035   bridge, checks, packet, plan, policy, readiness, store, workspace
recovery (inspect/resume/reconcile)   AF-023,024              controller, readiness, store, workspace
status  (projection)                  AF-002,030              packet (sanitize), policy (approval ledger)
doctor  (runDoctor)                   AF-001                  project, checks (resolveSpawn); the state dir resolver is injected
cli     (arcfactory commands)         integrates everything above
demo    (synthetic, real controller)  AF-036                  labels simulated parts; never claims them observed
```

Layering notes that differ from the original "domain only" rule:
- `status` imports `packet.sanitize` (mask secrets, escape control characters) so no secret and no forged line reaches a status line, and `policy.readApprovalLedger`/`openWaiting` so it reads approvals the same way the CLI does. It reads events and the map only; it never calls the controller.
- `doctor` imports `project` (the recipe loader) and `checks` (`resolveSpawn`, to judge `.cmd` shims). It takes the state-dir resolver as a parameter instead of importing `store`.
- `recovery` imports `controller` to continue a run after reconciling it; `inspectRun` reads through `store.openRunLogReadOnly` and never writes.
- `bridge` imports `checks/spawn.ts` for the one shared `resolveSpawn`.
- Required checks run, and the checker reads, in that pristine export of `candidate.head`, never in the maker's worktree: an ignored or untracked file, a clean/smudge filter or worktree config cannot make the checked tree differ from the committed one. Its creation and removal are `snapshot.create` / `snapshot.remove` effects that recovery reconciles by deleting any leftover. The receipt carries `materializedHead`, and readiness refuses a receipt whose `materializedHead` differs from its `candidateHead`. Consequence for owners: checks must be self-contained, because `node_modules` and other untracked files are absent (`doctor` warns). Read-only roles are bracketed by `repoFingerprint` as well as the maker: a checker that changes the base repository blocks the run.
- A guard-flagged candidate (AF-017) is reviewed only when the checker acknowledges it: the checker brief carries `guardFlags {paths, weakened, reviewDigest}` and the checker echoes `reviewDigest` as a result artifact of kind `guard-review` (no schema change; `CheckerResult.guardReviewDigest` records it). Guard paths are derived from the configured checks (files named in their args, `package.json` for package-manager runners, `*.config.*`/`tsconfig*.json`) plus `docs/arcfactory/` and `.arcfactory/`.
- **Approvals are signed, and what that does and does not buy.** `arcfactory approve`, `packet export --as` and `plan approve` sign what they record with HMAC-SHA256 over the canonical JSON of the approval (`store/approvalKey.ts`). The per-project random key is created on first use at `<arcfactory data root>/keys/<state dir name>.key` (mode 0600 where supported), outside the state dir and the workspaces dir. Every consumer reads approvals through `policy.readApprovalLedger`: a granted event without a valid `approvalMac` is treated as absent, shown in `status` as `bad_signature`, and recorded once as an `approval.refused` event (reason `bad_signature`). This raises the bar against a maker that can only write the run log (it cannot compute the MAC). It is NOT authentication of a person, and it does NOT stop other code running as the same OS user that can read the key file; the maker is not contained by it. Real containment needs the runtime sandbox (ADR-001; Gate 0). `plan approve` also signs its `plan.approved` event, but the plan gate still reads `map.json` in the repo: that signature is evidence, not yet enforced.
- One sanitizer (`packet.sanitize`) is the only way untrusted text (runner reasons, file names, finding text, receipt excerpts) reaches the CLI, status or packet Markdown: secrets are masked first (`packet.REDACTION_RULES`, also meant for `checks` to reuse), then every control or line-breaking character becomes a visible escape such as `\n`, so no value can start a line of trusted output. Approver names are refused when any token (case-folded, split on non-alphanumerics and camelCase) is an agent word; this is a mistake guard, `--as` is still an assertion.
- Exporting a packet under an approval drops that approval from the packet's pending list and satisfies the waiting item in `status` (a later `packet.exported` for the same run, slice and candidate at or under the item's target). An approved export destination that is itself a link, or that resolves outside the repo when it is inside it lexically, is refused.
- Private state lives in `projectStateDir`; maker worktrees live in the sibling `<stateDir>-workspaces/<runId>-<attempt>` (beside, not inside, the state dir, and both outside the repo).

## Seams under test (agreed from the PRD acceptance column)
A seam is a module's public interface. Tests cross only these. No test mocks an internal collaborator; real Git repos in temp dirs, real child processes, real files. Fakes only at true external seams: the role runner (arcStack/Claude Code) and the CI provider, and those fakes are labeled `simulated`.

| Module | Seam | Behaviors observed |
|---|---|---|
| store | `openRunStore(dir)`, `openRunLogReadOnly(dir)`, `projectStateDir` | gap-free seq, torn-line tolerance, effect intent/confirm/unknown, pending effects, single-writer lock, state dir refused inside the repo (by string and, with `realpath`, through symlinks/junctions); the read-only open never creates, repairs or locks |
| bridge | `invokeRole(runner, invocation)` | malformed/unsupported/mismatched result => blocked; legacy `estack` ids migrated at one adapter; unapproved log/push/PR detected |
| plan | `validateMap`, `orderSlices`, `reviseMap`, `approveMap`, `canLaunchMaker`, `promoteSpike` | dependency order, cycle refusal, revision invalidates approval, unapproved Product plan cannot launch maker |
| workspace | `createWorkspace`, `captureCandidate`, `scopeViolations` | isolated worktree, base repo untouched, exact head, changed paths |
| checks | `runCheck`, `resolveCheck`, `validateCiResult`, `guardChanges`, `staleReceipts`, `resolveSpawn` | fail vs blocked vs timeout vs spawn error distinguishable, unconfigured command refused, wrong-SHA/pending/unreachable/stale (`ci_stale`) CI never pass; Windows `.cmd`/`.bat` arguments with cmd.exe metacharacters refused |
| readiness | `evaluateReadiness` | ready only when all gates hold (including every open policy gate); stale/weakened/self-review/missing never ready |
| policy | `classifyRisk`, `decideAction`, `verifyApproval` | size raised not lowered, human-only never auto-approved, approval bound to action/target/candidate/expiry, injected text has no authority |
| packet | `buildPacket`, `exportPacket`, `verifySources`, `fiveLineReport` | secrets absent, manifest first, stale/missing source marked unavailable, two-project isolation |
| controller | `runSlice` | full journey with caps, repair loop, autonomous skipping, one writer; risk-derived policy gates (`gate:<name>`) stay open until an exact approval for the candidate exists |
| recovery | `inspectRun`, `resumeRun` | fault injection at every effect boundary => one coherent state or visible block, no duplicate effect |
| status | `projectStatus`, `renderStatus` | seven AF-030 items from events alone, source time, no model turn; a cancelled run reads as cancelled; an unknown-outcome effect names its manual reconcile step |
| doctor | `runDoctor` | runtime, state, runner and project items; blocked items carry one repair; no network or model call |
| cli | `main(argv, io)` | command surface, exit codes, error shape (NFR-08); `start --planner` asks the configured runner for a route and size and can only raise a size |

## Module contracts (wave 1; implementers may extend but not break these)
Every function is pure or takes injected `Clock`/runners. Return `Result<T>` (`{ok:true,value}|{ok:false,errors:string[]}`) for validation, never throw for expected refusals.

- **store**: `projectStateDir({projectId, repoRoot, userDataDir?, env?, platform?, realpath?})` (project-scoped, outside the repo, also after resolving symlinks and junctions; `realpath` is injectable and defaults to `fs.realpathSync` of the nearest existing ancestor on the host platform; `%LOCALAPPDATA%\arcfactory` on Windows, `$XDG_STATE_HOME` or `~/.local/state` elsewhere); `openRunStore(dir, clock?)` -> `RunStore { append, read, readRun, intend, confirm, markUnknown, pendingEffects, acquireWriterLock, inspectWriterLock }`; `openRunLogReadOnly(dir)` -> `{ read, inspectWriterLock }` for inspectors; `openApprovalSigner({stateDir, keysDir?, randomBytes?})` (creates the key on first use) and `openApprovalVerifier(...)` (never creates it; no key means nothing verifies).
- **bridge**: `validateInvocation`, `validateBridgeResult`, `invokeRole(runner, invocation, {pinnedVersion})`, `execRunner(cmd,args,{cwd,...})` (starts the command through `resolveSpawn`), a planner result may carry `route: {job, size}` (rejected for any other role), `scriptedRunner(script)` (labeled simulated), `migrateLegacyIdentifiers`, `snapshotEffects(repoRoot)` + `detectUnapprovedEffects(before, after, policy)`.
- **plan**: see seam table; map persisted as `docs/arcfactory/map.json` plus rendered `map.md`.
- **workspace**: `createWorkspace({repoRoot, base, dir})`, `captureCandidate(ws, {sliceId, attempt, clock})` (refuses a changed symlink whose target is absolute or leaves the repository), `repoFingerprint`, `scopeViolations(changedPaths, allowedPaths)`, `removeWorkspace`, `materializeHead({repoRoot, head, dir})` / `verifyMaterialized` / `removeMaterialized`: a detached, ref-restricted worktree created `--no-checkout` whose files are the raw committed blobs (no filter, attribute, hook or maker worktree state), at `<stateDir>-workspaces/<runId>-<attempt>-head`.
- **checks**: `resolveSpawn(command, args, {platform, env, pathExt?, exists?, cwd?})` -> `Result<{command, args, windowsVerbatimArguments?}>`: pure; POSIX and non-shim Windows executables are spawned unchanged; on Windows `npm` resolves to `npm.cmd` via PATH/PATHEXT and a `.cmd`/`.bat` runs as `cmd.exe /d /s /c` with every token double-quoted, and any argument containing `& | < > ^ % ! "`, a control character, or a trailing backslash is refused rather than escaped. `runCheck(def, {cwd, candidateHead, clock, runId})`, `resolveCheck(policy, id)`, `validateCiResult(raw, {candidateHead, provider})`, `guardChanges(changedPaths, defs)`, `staleReceipts(receipts, head)`.
- **readiness**: `evaluateReadiness(input)` -> `{state:'ready_for_owner_review'|'not_ready', reasons:string[]}`.
- **policy**: `classifyRisk`, `raiseSize`, `decideAction`, `verifyApproval` (optional `isAuthentic` hook: a bad signature is `bad_signature`), `authorizeToolCall`, `readApprovalLedger(events, signatureCheck?)`, `openWaiting(events, ledger)`, `isNonHumanApprover`.
- **packet**: `buildPacket`, `redact`, `REDACTION_RULES`, `sanitize`, `escapeControl`, `exportPacket`, `verifySources`, `fiveLineReport`.
- **domain event contract**: `EventDataShapes` in `src/domain/types.ts` is the payload shape per event type that the controller and recovery emit and that status, packet and recovery read; `StopReason` lives there too. Receipt causes include `ci_stale` (a passing CI result older than the allowed age).
- **controller gates**: `classifyRisk` over the slice text and allowed paths plus the candidate's changed paths yields policy gates (for example `security_review` for `auth/`). Each stays an open gate in readiness until an `Approval` with action `gate:<name>`, target and scope `slice:<id>`, bound to the exact candidate head, plan revision and run, is supplied in `SliceRunInput.approvals`. `product_plan_approval` is handled by plan approval, not here.

## Not in scope (PRD s3 Deferred)
arcRoom and ADR-003, hosted services, auto merge/deploy, parallel writers. Real Claude Code/arcStack integration (Gate 0) ships as the `RoleRunner` seam plus an `execRunner` adapter; it is **unverified** until run on Richard's Windows machine with the pinned plugin.

The Windows `.cmd`/`.bat` path of `resolveSpawn` is tested with an injected platform and file probe on a POSIX host; it has not been exercised against a real `cmd.exe` yet.
