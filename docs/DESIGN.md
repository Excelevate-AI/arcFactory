# arcFactory V1 technical design

Companion to `PRD.md` and ADR-001..003. Language per `/CONTEXT.md`. Vocabulary (module, interface, seam, adapter, depth) per the codebase-design skill.

## Stack
Node >= 22.18 running TypeScript source directly (erasable syntax only), `node:test`, no runtime dependencies. Git and project checks run through `execFile` (no shell strings). Works on native Windows 11 and POSIX; paths always built with `node:path`, never hard-coded separators.

## Shape
One deep module per concern, each with a small interface and its own directory. All depend only on `src/domain/`, never on each other, except where listed. The controller is the single integrator.

```
domain  (types, digest)               shared vocabulary
store   (run log, effects, lock)      ADR-001  AF-023
bridge  (arcStack contract)           ADR-002  AF-003
plan    (project map)                 AF-004,007,008,009,010
workspace (git worktree, candidate)   AF-013,015
checks  (runner, receipts, CI)        AF-016,017,019,021,022
readiness (ready_for_owner_review)    AF-015,018,019,021
policy  (approval, scope, risk)       AF-005,006,026,027,028
packet  (proof packet, export)        AF-029,031,032,033,034
controller (run engine)               AF-011,012,014,018-020,025,035   depends on all above
recovery (resume/reconcile)           AF-023,024                       depends on store, workspace, controller
status  (projection, doctor)          AF-001,002,030
cli     (arcfactory commands)         integrates
demo    (synthetic, real controller)  AF-036
```

## Seams under test (agreed from the PRD acceptance column)
A seam is a module's public interface. Tests cross only these. No test mocks an internal collaborator; real Git repos in temp dirs, real child processes, real files. Fakes only at true external seams: the role runner (arcStack/Claude Code) and the CI provider, and those fakes are labeled `simulated`.

| Module | Seam | Behaviors observed |
|---|---|---|
| store | `openRunStore(dir)` | gap-free seq, torn-line tolerance, effect intent/confirm/unknown, pending effects, single-writer lock, state dir refused inside repo |
| bridge | `invokeRole(runner, invocation)` | malformed/unsupported/mismatched result => blocked; legacy `estack` ids migrated at one adapter; unapproved log/push/PR detected |
| plan | `validateMap`, `orderSlices`, `reviseMap`, `approveMap`, `canLaunchMaker`, `promoteSpike` | dependency order, cycle refusal, revision invalidates approval, unapproved Product plan cannot launch maker |
| workspace | `createWorkspace`, `captureCandidate`, `scopeViolations` | isolated worktree, base repo untouched, exact head, changed paths |
| checks | `runCheck`, `resolveCheck`, `validateCiResult`, `guardChanges`, `staleReceipts` | fail vs blocked vs timeout vs spawn error distinguishable, unconfigured command refused, wrong-SHA/pending/unreachable CI never pass |
| readiness | `evaluateReadiness` | ready only when all gates hold; stale/weakened/self-review/missing never ready |
| policy | `classifyRisk`, `decideAction`, `verifyApproval` | size raised not lowered, human-only never auto-approved, approval bound to action/target/candidate/expiry, injected text has no authority |
| packet | `buildPacket`, `exportPacket`, `verifySources`, `fiveLineReport` | secrets absent, manifest first, stale/missing source marked unavailable, two-project isolation |
| controller | `runSlice` | full journey with caps, repair loop, autonomous skipping, one writer |
| recovery | `resumeRun` | fault injection at every effect boundary => one coherent state or visible block, no duplicate effect |
| status | `projectStatus`, `runDoctor` | seven AF-030 items from events alone, source time, no model turn |
| cli | `main(argv, io)` | command surface, exit codes, error shape (NFR-08) |

## Module contracts (wave 1; implementers may extend but not break these)
Every function is pure or takes injected `Clock`/runners. Return `Result<T>` (`{ok:true,value}|{ok:false,errors:string[]}`) for validation, never throw for expected refusals.

- **store**: `projectStateDir({projectId, repoRoot, userDataDir?})` (project-scoped, outside the repo; `%LOCALAPPDATA%\arcfactory` on Windows, `$XDG_STATE_HOME` or `~/.local/state` elsewhere); `openRunStore(dir, clock?)` -> `RunStore { append, read, readRun, intend, confirm, markUnknown, pendingEffects, acquireWriterLock }`.
- **bridge**: `validateInvocation`, `validateBridgeResult`, `invokeRole(runner, invocation, {pinnedVersion})`, `execRunner(cmd,args)`, `scriptedRunner(script)` (labeled simulated), `migrateLegacyIdentifiers`, `snapshotEffects(repoRoot)` + `detectUnapprovedEffects(before, after, policy)`.
- **plan**: see seam table; map persisted as `docs/arcfactory/map.json` plus rendered `map.md`.
- **workspace**: `createWorkspace({repoRoot, base, dir})`, `captureCandidate(ws, {sliceId, attempt, clock})`, `repoFingerprint`, `scopeViolations(changedPaths, allowedPaths)`, `removeWorkspace`.
- **checks**: `runCheck(def, {cwd, candidateHead, clock, runId})`, `resolveCheck(policy, id)`, `validateCiResult(raw, {candidateHead, provider})`, `guardChanges(changedPaths, defs)`, `staleReceipts(receipts, head)`.
- **readiness**: `evaluateReadiness(input)` -> `{state:'ready_for_owner_review'|'not_ready', reasons:string[]}`.
- **policy**: `classifyRisk`, `raiseSize`, `decideAction`, `verifyApproval`, `authorizeToolCall`.
- **packet**: `buildPacket`, `redact`, `exportPacket`, `verifySources`, `fiveLineReport`.

## Not in scope (PRD s3 Deferred)
arcRoom and ADR-003, hosted services, auto merge/deploy, parallel writers. Real Claude Code/arcStack integration (Gate 0) ships as the `RoleRunner` seam plus an `execRunner` adapter; it is **unverified** until run on Richard's Windows machine with the pinned plugin.
