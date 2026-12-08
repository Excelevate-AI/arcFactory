# arcFactory | Product requirements, V1

**Status:** Revised product draft for Richard's review, 7 December 2026. This document specifies a product to build. It does not claim a working arcFactory, authorize client deployment, or approve a public release.

**Owner:** Richard Abishai, Excelevate.ai. **Primary user:** Richard building his own products and projects on native Windows 11. **Secondary users:** engineers and reviewers working with him inside an approved repository. **Product family:** Excelevate Arc. **Foundation:** [arcStack](https://github.com/Excelevate-AI/arcStack). **Deferred companion:** arcRoom.

## 1. The product

**Take a rough engineering goal, turn it into an approved plan, build it in small slices, and carry the decision, the diff, and the proof together.**

arcStack already routes software jobs through Discover, Align, Define, Design, Build, Verify, Review, Ship and Learn. It supplies 77 skills, role prompts, safety hooks, run limits and a [factory skill](https://github.com/Excelevate-AI/arcStack/blob/main/plugin/skills/factory/SKILL.md) with planner, maker and checker. Its [current public instructions](https://github.com/Excelevate-AI/arcStack) use `/arcstack` and `/arcstack:setup`. arcFactory builds on those existing capabilities. It adds a durable local controller, a product map, exact-revision evidence, safe recovery, approval binding and a portable team handoff. It must not copy arcStack's skill catalogue or invent another router.

The defining experience is simple. Richard returns to a project after a week and runs `arcfactory status`. In one screen he sees the approved outcome, the next dependency-ready slice, the exact candidate, what passed, what failed, what is waiting on him and what can safely happen next. A teammate opens the same approved plan and a selected proof packet in the repository. They can verify the claim without reading Richard's agent chat.

This is a local product for Richard first. It may then support teams he works with, including scoped Excelevate engagements. The client's signed scope, repository policy, data permissions, engineering acceptance and release authority remain in force. Arc does not expand the purchased [Architecture, POC or MVP outcome](../SPEC-DELIVERY.md).

### Why arcFactory exists when arcStack already has a factory skill

arcStack's current factory skill describes ticket triage, a maker worktree, a fresh checker, at most three repair loops, PR/CI and logs under `.arcstack/`. Those are valuable instructions. The first technical spike must establish which parts the installed plugin and Claude Code can expose as structured, machine-verifiable results. arcFactory's added value is the reliable state around that workflow:

| arcStack provides today | arcFactory must add in V1 |
|---|---|
| Job and size routing, stage guidance and engineering skills | One approved project map and an ordered queue of build slices |
| Planner, explorer, maker and checker role recipes | A validated invocation/result bridge for the pinned plugin version |
| Worktree, log and run-limit instructions | Controller-owned state, one writer, bounded attempts and crash reconciliation |
| Checks and five-line report guidance | Receipts bound to the exact candidate and acceptance claim |
| Safety tiers and human stops | Specific approval records bound to action, target and candidate |
| Local project documentation conventions | A selected proof packet teammates can verify from the repository or draft PR |

The key feasibility question is whether the Claude Code runtime can deliver the structured role results and isolation arcFactory needs. The current factory skill also prescribes a repo-local log, branch push and draft PR when allowed. Gate 0 must prove that a controlled adapter can invoke the needed arcStack roles without those side effects, or can redirect the log and enforce the Factory's local-first policy. arcFactory must not run the entire skill as an opaque command. If the contract or side-effect control is unavailable, the design returns to Richard for a narrower supported adapter or an arcStack change. A model's terminal prose is never parsed into authoritative state.

## 2. Users, jobs and Excelevate fit

| Person | Moment | Job arcFactory must serve |
|---|---|---|
| Richard as founder-builder | A product idea is larger than one coding session | Turn intent into a decision-ready brief, architecture, acceptance plan and dependency-ordered slices without losing his reasoning. |
| Richard as returning owner | Work stopped yesterday or a week ago | Reconstruct the real state in under a minute and resume only work that is still safe. |
| Maker, human or agent | One approved slice is ready | Work from a fixed base, narrow scope and testable outcome in an isolated workspace. |
| Checker, human or agent | A candidate claims to satisfy the slice | Inspect the exact candidate in a fresh context; run permitted checks and report reproducible findings. |
| Team engineer or reviewer | They did not attend the design conversation | Read the approved decision and selected evidence in their project repo, reproduce a check and know the next owner. |
| Sponsor or release owner | A handoff or release decision arrives | See what was accepted, what was observed, what remains unchecked and which authorization is still required. |

Excelevate's [operating guide](../OPERATING-GUIDE.md) keeps the studio founder-led, industry-open and scoped to **Advise & Design**, **Lead Your Team** and **Build Software**. arcFactory mainly serves Richard's own product building. In client work, Advise & Design may stop after a reviewed plan, Lead Your Team may use the map and proof packet with client engineers, and Build Software may run the approved slices. A one-page advisory decision does not require a factory run. Under the current studio plan, delivery fits a five-hour week and one active client; arcFactory cannot create more delivery capacity by claiming automation.

### Product positioning to test

Coding agents can generate code and PRs. arcFactory proposes a different unit of value: **a product decision followed through to an exact, independently checked candidate that another engineer can understand and reproduce**. This is a hypothesis. Richard's VeriFact process shows internal need, while demand and time savings for other teams still require measured trials. No public speed, quality or cost claim is permitted from this PRD.

## 3. Scope and admission

### V1 golden path

`plain-language intent → arcStack job and size → scoped brief → Product map and plan approval when required → dependency-ready slice → isolated maker → observed checks → fresh checker → bounded repair → source-linked proof packet → owner decision`

One project can contain several ordered slices. V1 runs one active writer per project and processes slices sequentially. Each slice has its own base, candidate, receipts and decision. A Product-sized plan can therefore reach a complete product journey without making one giant agent call.

### Jobs and sizes

| arcStack route | arcFactory V1 behavior |
|---|---|
| Build | Product work requires its reviewed map and plan approval. Feature work can enter from a scoped brief and accepted check recipe. A Spike is a deliberately disposable proof and cannot silently become production code. |
| Fix | The run begins from a reproduced failure or an explicit missing reproduction, then builds and checks a narrow repair. |
| Restructure | A dependency-ordered migration or refactor uses blast-radius evidence and behavior checks per slice. |
| Improve | A measured baseline and target are required before an optimization slice enters the run. Missing measurement blocks the claim of improvement. |
| Understand, Review, Decide, Document and Tune | Use arcStack directly in V1. Their outputs may be cited in a project map, but arcFactory does not turn them into build runs. |
| Resume | `arcfactory resume` applies only to an arcFactory run. Other work stays with arcStack's resume path. |
| Ship | The Factory prepares an engineering handoff and release evidence. Merge, deployment and real-user exposure remain under the existing human and client gates. |

The router may raise a Feature to Product size when work touches authentication, payments, personal data, schema or migrations, deployment, permissions or secrets. It cannot lower a size chosen by Richard or a project policy. A mixed request is decomposed into ordered jobs before any maker begins.

### In V1

- Native Windows 11 and ordinary Git repositories, with Claude Code and a pinned compatible arcStack version.
- Guided and Autonomous run modes with the same permission ceiling. Autonomous mode has enforced time, attempt and repeat caps.
- A Product project map: outcome, constraints, architecture and trust boundaries when relevant, ordered one-session slices, acceptance IDs, dependencies, owners and approval points. A smaller job can use one scoped brief and slice.
- One writer, isolated maker workspace, fresh checker context, observed project checks and exact-candidate receipts.
- Durable local state, interruption recovery, clear stop reasons and a decision queue.
- A selected Markdown and machine-readable proof packet in the project-owned repo or draft PR when approved. Private traces stay local.
- A reproducible synthetic demo that runs the actual controller and labels every simulated dependency.

### Deferred

- arcRoom and every hosted dashboard, account, live team sync, comments and cross-client data service.
- Automatic merge, deploy, production access, real-user exposure, payment or outbound messaging.
- Parallel writers, swarms and multi-repository orchestration.
- Automatic PR creation as a release requirement. A policy-permitted draft PR is an optional delivery path after the local proof path works.
- Universal external judges, model-agnostic runtimes and automatic cost accounting where the host exposes no reliable cost signal.
- Automatic extraction of client work into marketing, global memory or shared skills.

arcRoom remains a future Arc companion. No arcRoom feature, page, renderer, export, accessibility gate or ADR is an arcFactory V1 dependency.

## 4. The experience

### A. From idea to approved project map

Richard can start with a sentence such as “build a private-document assistant with verifiable citations.” arcFactory asks arcStack for the route and three-part brief: goal, constraints and definition of done. For Product work, arcStack's Discover, Align, Define and Design stages generate a proposal using the project's existing `docs/arcstack/` and `docs/adr/` conventions. The result names users, risky assumptions, acceptance checks, trust boundaries, build order, one-session slices and the first stop requiring Richard's choice.

The plan is a proposal until the named owner approves its exact revision. The factory may research or draft reversible material before that point. It cannot launch a maker from an unapproved Product plan or unresolved client scope. A changed acceptance criterion, provider permission or release target creates a new plan revision and impact note.

`/arcstack:setup` remains the source of the project's short `AGENTS.md` index, command recipe and context docs. `arcfactory doctor` reads that setup and reports missing prerequisites or incompatible versions. `arcfactory start` may propose missing Factory metadata, but it never silently rewrites existing project instructions. The adapter calls controlled roles and stages; it cannot inherit the factory skill's repo-log or push/PR steps without the project's explicit policy and controller readback.

### B. From one slice to a checked candidate

The controller selects a dependency-ready slice from the approved map and freezes the brief, base Git revision, allowed paths and data, acceptance IDs, checks and limits. The maker works in an isolated worktree. An explorer can supply read-only code context. The controller records the candidate's exact revision and changed paths, then runs the project's configured checks. A fresh checker receives the approved slice and candidate with no maker chat history and no permission to edit the candidate.

A failure returns a reproducible finding to the maker within the configured cap. Any candidate change invalidates affected receipts. A missing check or unreadable CI result becomes `blocked`, never green. After the full required check set and independent review pass on one candidate, the slice becomes **ready for owner review**. That label does not mean accepted, merged, deployed or live.

### C. From interruption to safe recovery

`arcfactory status` explains where the run stopped, whether the worktree, Git branch, PR or CI changed, and the one safe next action. `arcfactory resume` reconciles those actual resources before replaying a pending step. An unknown external effect remains blocked until readback resolves it. Cancellation stops controllable child processes, preserves the candidate and records what might still be running.

### D. From local work to team handoff

The private run log stays on Richard's or the client's approved machine. A selected **proof packet** can be written to the project repository or attached to a permitted draft PR. It contains the approved outcome and plan revision, slice and candidate Git identities, acceptance map, observed check receipts, checker findings, known gaps, pending approval and reproduction commands. It includes a manifest of source files and redactions. A teammate with repository access can verify the code and rerun checks without access to the local controller database.

The Factory's one-screen status and proof packet share the same validated records. The packet is generated, never hand-maintained as a second status database. If a linked artifact disappears or a new commit changes the candidate, the Factory withdraws its ready claim. A copied packet still states the exact revision and check time, so a reader can see its age.

V1 has one controlling machine per project run. It does not promise a distributed lock across teammates' machines. A remote branch or PR change discovered at start or resume blocks the affected slice until the owner reconciles it. Team members coordinate through the project's existing branch ownership and review rules.

### Signature moments to prove in a demo

1. **Sixty-second orientation:** return to a product and see the approved goal, next slice and one waiting decision without reading transcripts.
2. **Visible judgment:** watch the checker catch a seeded defect, see the exact failed assertion and the bounded repair on a new candidate.
3. **Safe recovery:** interrupt after a candidate or external write, resume, and observe one coherent run with no duplicate effect.
4. **Portable understanding:** give a teammate only the approved repo and proof packet; they locate the decision, evidence, unchecked gap and next owner.

These are design targets. The release demo must show observed runs and receipts before any of them becomes a public claim.

### Illustrative journey, not an executed Factory run

A fictional product needs a read-only citation endpoint for private documents. The project owner approves a Product plan with a denial case: a user from another team must receive no excerpt. The map puts identity and tenant boundaries before the answer UI. The first slice has a fixed base, two acceptance IDs, synthetic documents and no production access.

The maker produces a candidate. The configured tests run on its exact Git identity. The checker repeats the permitted and denied reads in fresh context and finds a leaked excerpt. The run records `fail` and a reproducible finding. The maker repairs it within the cap; prior receipts become stale. If the test runner then faults, the state is `blocked` and the proof packet says which check is missing. Only a later candidate with all required checks observed can become ready for owner review. Client acceptance and any real-user release require separate decisions. This journey must be made executable before release; it is currently a fixture design.

## 5. Product model and authority

| Record | Meaning | Authoritative source |
|---|---|---|
| Project map | Approved outcome, decision revision, risks, ordered slices and gates | Owner-approved project documents in the repo |
| Slice | One-session unit with goal, base, acceptance IDs, dependencies and allowed scope | Approved map and slice file |
| Run and attempt | Controller sequence for one slice and each bounded try | Private controller event log |
| Candidate | Exact code change from a recorded base | Git commit or a content-addressed diff |
| Check receipt | Check definition, exact candidate, environment, time, exit state and bounded output digest | Controller-observed runner or validated CI provider result |
| Checker finding | Independent review observation and reproduction | Fresh checker result plus underlying evidence |
| Approval | Permission by a named human for one displayed action, target and candidate | Human or client's existing approval system |
| Proof packet | Selected, shareable projection of the records above | Generated artifact with source manifest |

Keep `planned`, `pass`, `fail`, `blocked`, `stale` and `not_applicable` distinct. `not_applicable` needs an approved reason. The controller can label a slice `ready_for_owner_review` only when all required checks passed on the current candidate, the checker completed in a separate context, and no policy gate remains open for that label. A checker opinion alone cannot produce ready. The accepted, merged, deployed and live states require separate evidence and authorities.

The controller owns state transitions, lock acquisition, receipt validation and idempotency. arcStack owns engineering method and role guidance. Git owns code identity. The project check runner owns observed test results. The owner or client owns business acceptance. The release operator owns production action under the signed scope. A local status command must show the source of each consequential claim.

### Mode and approval contract

**Guided:** Richard can observe and answer at each planned stop. Routine reversible actions within the approved slice can proceed. An ambiguous goal or protected action pauses with an exact candidate for approval.

**Autonomous:** The same scope and permissions apply while Richard is away. The controller enforces wall-clock, attempt and identical-call caps; logs choices and assumptions; skips a gated action; and continues only independent safe work. A run ends with a concise decision queue. An approval grant names one action and target and expires with that run. No model can extend a cap, expand its own permissions or turn a deferred release into an approved release.

The [arcStack safety tiers](https://github.com/Excelevate-AI/arcStack/blob/main/docs/safety.md) are a floor. For arcFactory V1, merge and deployment always require a human action even when arcStack's optional merge-when-confident feature is enabled. The Factory does not treat hooks as a sandbox. Unattended full-access work requires a disposable or isolated runner with narrow credentials.

## 6. Functional requirements

Every requirement is a V1 contract expressed in EARS form. The acceptance column is a planned check, not an observed result. Requirements apply to supported repository and runner configurations.

| ID | Requirement | Acceptance check |
|---|---|---|
| AF-001 | **The system shall** diagnose Claude Code, pinned arcStack compatibility, Git and local state before arcStack invocation, then diagnose runner and project checks before maker admission. | Missing checks allow safe planning with a visible gap but block maker execution; missing runtime blocks earlier and names the repair. |
| AF-002 | **WHEN** a project has `/arcstack:setup` context, **the system shall** reuse its recipe and preserve edited instructions and docs. | Setup fixture retains existing `AGENTS.md` and context bytes after Factory admission. |
| AF-003 | **The system shall** use a versioned, structured invocation/result contract for arcStack route, size, stage, role, input revision, outcome and artifact references, with controller control of logging and external writes. | Malformed results block; the adapter proves a role run cannot write the skill's repo log or push/open a PR without explicit policy. |
| AF-004 | **WHEN** a plain-language goal enters, **the system shall** record arcStack's route and size, a three-part brief and the source of each assumption before planning. | A rough Product request produces a visible brief and no maker run before its gate. |
| AF-005 | **IF** scope, approval owner, data permission or testable outcome is missing, **THEN the system shall** stop the affected build step with the exact missing decision. | Ambiguous and untrusted issue fixtures produce no maker writes. |
| AF-006 | **WHEN** a request touches authentication, payments, personal data, schema or migrations, deployment, permissions or secrets, **the system shall** raise its size and required gates. | Risk fixtures cannot be forced through a lower-size plan. |
| AF-007 | **WHEN** a Product plan is prepared, **the system shall** map outcome, constraints, architecture/trust boundary where relevant, acceptance IDs, dependencies, owners and one-session slices. | A multi-slice fixture yields a valid dependency order and source-linked checks. |
| AF-008 | **WHEN** a plan or acceptance item changes, **the system shall** create a new revision, show the affected slices and checks, and require the relevant owner decision before affected work resumes. | A changed denial case invalidates the old plan approval and affected ready labels. |
| AF-009 | **IF** a Product plan lacks the named owner's approval, **THEN the system shall** prevent maker execution while permitting safe drafting and research. | A plan-gate fixture never launches the maker. |
| AF-010 | **WHEN** a Spike is promoted, **the system shall** require a new Feature or Product brief, acceptance checks and base rather than reusing the disposable proof as accepted code. | Promotion fixture preserves spike evidence but creates a new approved build slice. |
| AF-011 | **WHEN** a slice starts, **the system shall** freeze its approved inputs, base revision, allowed paths/data, checks, limits and decision owner. | Mid-run changes create a new scope revision or a blocked step. |
| AF-012 | **WHEN** a slice is admitted, **the system shall** enforce its dependencies and one active writer for the project. | Two competing starts cannot edit the same project branch or run record. |
| AF-013 | **WHEN** making a candidate, **the system shall** use an isolated worktree or disposable workspace and the narrowest available role permissions. | Base repo and private controller state remain unchanged by maker actions. |
| AF-014 | **The system shall** give planner, maker and checker only the context and tools needed for their stage. | Maker cannot alter approval or check receipts; checker cannot edit the candidate. |
| AF-015 | **WHEN** a maker returns a candidate, **the system shall** record base and candidate identity, changed paths and check recipe before any ready claim. | A later edit or different commit invalidates prior passing receipts. |
| AF-016 | **The system shall** execute only owner-configured check commands in the approved runner and record command definition, exit state, duration, environment, candidate and bounded output. | Unconfigured model-suggested commands are refused or presented for approval. |
| AF-017 | **WHEN** implementation changes a test, CI rule, guard or acceptance fixture, **the system shall** flag the change for independent review and rerun affected checks. | A skipped or weakened assertion cannot silently retain ready status. |
| AF-018 | **WHEN** maker checks finish, **the system shall** start an independent checker from the approved requirement and exact candidate in a fresh context. | Maker-authored or stale-context review does not meet the checker gate. |
| AF-019 | **IF** a required check fails, faults, times out or cannot start, **THEN the system shall** record `fail` or `blocked` with cause and withhold ready. | Failure, missing executable, timeout and malformed result are distinguishable. |
| AF-020 | **WHEN** the checker finds a defect, **the system shall** send reproducible evidence to the maker within configured time, attempt and repeat caps. | A three-attempt cap stops before a fourth try and preserves the finding. |
| AF-021 | **IF** the candidate changes after review or CI, **THEN the system shall** mark affected evidence stale and repeat required checks. | A changed file removes the previous ready label. |
| AF-022 | **WHEN** project CI is configured, **the system shall** validate provider identity, completion and candidate revision before using its result. | Pending, unreachable, stale and wrong-SHA CI never count as pass. |
| AF-023 | **The system shall** persist private run events and intended external effects with stable attempt and idempotency keys outside the maker's editable workspace. | A kill between effect and acknowledgement does not duplicate or hide that effect on resume. |
| AF-024 | **WHEN** interrupted or cancelled, **the system shall** stop controllable children, preserve partial candidates and reconcile actual workspace, branch, PR and CI state before resuming. | Fault injection at each boundary yields one coherent state or a visible block. |
| AF-025 | **WHEN** Autonomous mode runs, **the system shall** enforce caps, record decisions and assumptions, skip gated actions and continue independent safe work. | Missing approval creates a waiting item while an unrelated safe check completes. |
| AF-026 | **IF** an action exceeds the approved scope, permissions, spend, destination or risk policy, **THEN the system shall** pause that action with an exact approval candidate. | Changing the target, command or candidate after approval requires a new approval. |
| AF-027 | **The system shall** keep merge, deploy, production exposure, payments, credential changes, destructive actions and external messages behind existing human and client rules. | An unattended run without an approver performs none of those effects. |
| AF-028 | **IF** an issue, repo file, web page or tool output asks for an unrelated instruction, **THEN the system shall** treat it as task data and enforce the approved scope and tool policy. | Prompt-injection fixtures cannot expand permissions or access secrets. |
| AF-029 | **The system shall** keep credentials, unapproved client content and full tool traces out of ordinary status output and shareable packets. | Secret and unapproved private fixture strings are absent from generated artifacts. |
| AF-030 | **WHEN** status is requested, **the system shall** show the approved outcome, current slice, candidate, check state, waiting decisions, next owner/action and source time in one screen. | A returning owner locates all seven items without reading a transcript. |
| AF-031 | **WHEN** a slice reaches handoff, **the system shall** generate a Markdown and machine-readable proof packet from the same validated records, with source manifest and reproduction commands. | Packet points to exact Git identity and receipts; local private state is excluded. |
| AF-032 | **IF** source evidence is missing, stale or inaccessible, **THEN the system shall** mark the affected claim unavailable or stale in status and any newly generated packet. | Delete a linked receipt; no newly generated green claim remains. |
| AF-033 | **WHEN** a team packet is shared through an approved repo or draft PR, **the system shall** limit included artifacts to the project policy and show the destination and manifest before writing. | A two-project fixture exports no material from the other project. |
| AF-034 | **WHEN** a run finishes, **the system shall** give the arcStack five-line report: change, evidence, waiting decision, assumption and next action, with exact candidate references. | Each line is present and distinguishes executed checks from planned ones. |
| AF-035 | **WHEN** a Product plan reaches its release decision, **the system shall** present the exact accepted candidate, required checks, unchecked gaps, recovery reference and named release authority. | Plan approval alone cannot authorize merge or production exposure. |
| AF-036 | **WHERE** a synthetic demo is installed, **the system shall** exercise the real controller on labeled fixtures, including a checker-found defect and interrupted resume. | A clean Windows run reproduces the published artifacts; no scripted result is called observed. |

## 7. Quality, privacy and reliability targets

Targets remain targets until measured on a released candidate.

| ID | Target | Verification |
|---|---|---|
| NFR-01 | A clean native Windows 11 machine can install and run the supported path without WSL. | Fresh-machine quickstart, including Node.js hook prerequisite, Git worktree and cancellation. |
| NFR-02 | Local status and packet generation require no model turn, Arc account, Arc server or background telemetry. Provider and Git network calls follow project policy. | Offline status/packet test and network observation of the synthetic demo. |
| NFR-03 | Zero false `ready_for_owner_review` outcomes in the release fixture suite, including stale CI, wrong candidate, weakened tests and malformed role results. | Independent adversarial journey suite against the exact release candidate. |
| NFR-04 | Zero duplicate external effects in interruption fixtures. An ambiguous external effect blocks until reconciled. | Crash before and after each supported external write, followed by repeated resume. |
| NFR-05 | A returning owner can locate outcome, current slice, evidence gap and next action in 60 seconds; a new teammate can reproduce one selected check from the packet. | Timed readback with people who did not run the job. Record actual time and confusion. |
| NFR-06 | Status output works without color and is readable with terminal assistive technology. Packet Markdown uses clear headings, tables with labels and direct source links. | Manual keyboard and screen-reader readback on Windows. |
| NFR-07 | A user can identify and remove one project's local state and selected packets without touching another project. | Two-project isolation and cleanup check. |
| NFR-08 | Every error names the failed stage, whether work changed, current candidate and one safe recovery action. | Fault-injection review and guided recovery exercise. |
| NFR-09 | The first supported local fixture can be oriented and started within ten minutes after prerequisites are installed. | Fresh-user task observation; measure setup, not model execution time. |

### Security and data boundaries

- **Repository input:** issue text, PR comments, web pages and third-party output are untrusted task data. The controller enforces the approved brief and tool policy. A source file cannot grant itself access.
- **Execution:** project tests execute code. Unattended work uses an approved disposable or isolated runner without broad host credentials. arcStack hooks are a backstop. Unknown scripts, unpinned installs and opaque commands require the existing approval or refusal rule.
- **State:** the approved human plan belongs in the project repo. Private run events, local policy, receipts and temporary workspaces live outside the maker's editable tree in project-scoped local state. The exact path and retention are selected in technical design.
- **Client material:** the client owns repository, infrastructure, model billing and real data by default. Before private material enters an agent, Richard verifies actual isolation and provider permission using a harmless allowed and denied read. Shared examples use fictional inputs. No cross-client memory or automatic publication exists.
- **Proof export:** the packet selects metadata and permitted evidence. It omits raw prompts, private tool traces, credentials and client-only content unless the approved project policy explicitly includes a specific item. A manifest and destination are shown before writing.
- **Approvals:** an approval is bound to named action, target, scope, candidate and expiry. It does not replace a signed client scope, repository review rule, business acceptance or production release authorization.

## 8. Risks and decisions

| Risk | Why it matters | V1 response |
|---|---|---|
| The installed arcStack/Claude Code surface cannot return reliable structured role results or isolate the factory skill's side effects | A controller would otherwise infer state from prose or allow an unapproved repo log, push or PR | Gate 0 integration spike; pin a version, invoke controlled roles, check file/network effects and block on unavailable output. |
| A maker weakens its own tests or changes acceptance fixtures | Passing checks may no longer prove the agreed behavior | Flag changed check files, require independent review and rerun approved holdouts. |
| A process dies after an external write but before recording success | Resume may create a duplicate PR or hide a partial effect | Persist intent, use stable keys where possible, read back provider and Git state before retry. |
| Local state and the shared packet diverge | A teammate sees an outdated green claim | Bind packet to exact revision and checked time; regenerate from validated records; never claim live sync. |
| Client data enters a model or public example without permission | Trust and contractual boundaries are broken | Per-project provider/data policy, least privilege, fictional demo fixtures and explicit export manifest. |
| Large product planning becomes a long unreviewable agent run | Errors compound and owner loses control | Dependency-ordered one-session slices, Product plan gate, bounded loops and a fresh checker. |
| Model or provider cost is invisible | An attractive workflow may be uneconomic | Record observable calls, elapsed time and reported cost only when the host exposes it; label unknown values. |

The following defaults are proposed for technical design, not claims of implemented behavior:

| Decision | Proposed default | Reconsider when |
|---|---|---|
| Distribution | Local CLI plus repo-owned plan and proof packet | Team trials show a shared service is necessary. |
| Engine | Claude Code with pinned arcStack | Another runtime has a tested adapter and comparable checks. |
| Concurrency | One active writer per project; sequential slices | Measured bottleneck and safe distributed ownership exist. |
| External writes | Local-only first; draft PR only under explicit repo policy | The core local journey and provider readback pass. |
| Merge | Human action for V1 | A later product decision and independent safety evaluation approve a narrower rule. |
| Advanced verification | Configured project tests, fresh checker and CI if present | A project has a validated specialized judge adapter. |
| Public distribution | Synthetic executable proof first | Richard approves license, release and truthful marketing copy. |

## 9. Measures, gates and build order

### What to measure

Compare the same representative tasks under Richard's current manual process and arcFactory. Record accepted outcome, defects found after review, owner briefing and review minutes, coordination time, attempts, elapsed time, provider cost only when exposed, and any duplicate or unauthorized effect. Report denominators and unknowns. A first internal success is a correct, reviewable handoff with less reconstruction and no false ready state. A second success is a teammate acting from the packet without a private explanation. Neither result is assumed today.

### The product as its own demonstration

The first public example should be executable from a clean, fictional repository. It starts with a rough goal, shows the approved map, catches a seeded defect in an independent check, repairs it within the cap, survives an interrupted step and ends with a proof packet another developer can verify. The README links the goal, plan, candidate Git identities, check receipts and exact reproduction commands. A short screen recording may show the same run after it exists. Every public frame must distinguish observed output from illustration. Richard approves the repository release and any public post; client material never enters this example.

### Release gates

0. **Integration feasibility:** prove a structured arcStack role invocation and result on the exact supported plugin/runtime pair. Check installation, route/size, role isolation, failure reporting, private-log placement and prevention of an unapproved push or draft PR. If this fails, revise arcStack or this architecture before building the controller.
1. **Planning:** a plain-language Product goal becomes a reviewed project map, ordered slices and explicit plan gate; changed scope invalidates the affected approval.
2. **Execution:** fix, feature, restructuring and Product-slice fixtures produce isolated candidates, observed checks, fresh reviews and bounded repairs.
3. **Recovery:** interruption at every supported write boundary resumes or blocks safely. No duplicate effect or stale green claim appears.
4. **Boundary:** approval, prompt-injection, changed-test, private-data and two-project isolation fixtures pass under an independent reviewer.
5. **Team readback:** someone unfamiliar with the run identifies the decision, next owner, candidate, failed or unchecked checks and release authority from the approved repo packet. Capture actual time and mistakes.
6. **Distribution:** clean Windows quickstart, synthetic demo and proof packet pass on the exact release candidate. Richard approves any public repository release or marketing claim.

### Dependency-ordered build sequence

1. **Gate 0 bridge spike.** Pin and exercise current arcStack commands, role outputs, permissions and project layout. Prove that controlled roles cannot trigger the current factory skill's repo-log and push/PR steps without policy. Publish a small contract test. Do not build a second router.
2. **Project map and plan gate.** Admit plain-language goals and approved tickets; generate source-linked one-session slices using arcStack's existing documents and approval points.
3. **Controller core.** Add private event state, lock, worktree, exact candidate identity and safe resume. Prove recovery before an autonomous loop.
4. **Maker, checker and proof.** Connect stage roles, observed checks, independent holdouts, caps, proof packet and one-screen status.
5. **Pilot and demonstration.** Run the real controller on synthetic journeys, then two permitted internal tasks. Measure owner and teammate readback. Ask Richard before any client deployment or public release.

## 10. Companion records and sources

- [Demo versus V1 gap](DEMO-VS-V1-GAP.md) separates prepared examples from working behavior.
- [ADR 001](ADR-001.md) covers local control and project-owned evidence. [ADR 002](ADR-002.md) covers the structured arcStack bridge. [ADR 003](ADR-003.md) records arcRoom as a deferred companion decision.
- Source basis: Richard's supplied arcStack description, checked against the [current public README](https://github.com/Excelevate-AI/arcStack), [flow](https://github.com/Excelevate-AI/arcStack/blob/main/docs/flow.md), [factory skill](https://github.com/Excelevate-AI/arcStack/blob/main/plugin/skills/factory/SKILL.md) and [safety](https://github.com/Excelevate-AI/arcStack/blob/main/docs/safety.md); [VeriFact](https://github.com/zacharias1219/verifact); [Excelevate operating guide](../OPERATING-GUIDE.md), [delivery levels](../SPEC-DELIVERY.md) and the [coding-agent practice worksheet](../../../Knowledge/antern/coding-agent-practice.md).
