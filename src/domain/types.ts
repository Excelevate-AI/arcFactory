// Shared domain vocabulary for arcFactory V1. See CONTEXT.md for definitions.
// Rule: only erasable TypeScript syntax (no enums, no parameter properties) so Node runs it directly.

export type Iso = string; // ISO-8601 UTC timestamp
export type Sha = string; // full git commit id: 40 hex (SHA-1 repository) or 64 hex (SHA-256 repository); see commit.ts

/** PRD s5: these six states stay distinct. `not_applicable` needs an approved reason. */
export type CheckState = 'planned' | 'pass' | 'fail' | 'blocked' | 'stale' | 'not_applicable';

/** arcStack routes. Only the first four become arcFactory build runs in V1. */
export type Job =
  | 'build' | 'fix' | 'restructure' | 'improve'
  | 'understand' | 'review' | 'decide' | 'document' | 'tune' | 'resume' | 'ship';
export const FACTORY_JOBS = ['build', 'fix', 'restructure', 'improve'] as const satisfies readonly Job[];

/** Ordered: spike < feature < product. A router may raise a size; it can never lower one. */
export type Size = 'spike' | 'feature' | 'product';
export const SIZE_ORDER: readonly Size[] = ['spike', 'feature', 'product'];

export type Mode = 'guided' | 'autonomous';
export type Role = 'planner' | 'explorer' | 'maker' | 'checker';
export type Stage =
  | 'discover' | 'align' | 'define' | 'design' | 'build' | 'verify' | 'review' | 'ship' | 'learn';

export interface Assumption { text: string; source: string }

/** AF-004: goal, constraints and definition of done, with the source of each assumption. */
export interface Brief {
  goal: string;
  constraints: string[];
  definitionOfDone: string[];
  assumptions: Assumption[];
}

export interface AcceptanceItem {
  id: string;           // e.g. "AC-1"
  text: string;
  checkIds: string[];   // CheckDefinition ids that observe it
}

/** One-session unit of work in the approved map. */
export interface Slice {
  id: string;           // e.g. "S1"
  title: string;
  goal: string;
  dependsOn: string[];  // slice ids
  acceptanceIds: string[];
  allowedPaths: string[];  // repo-relative path prefixes or globs the maker may change
  allowedData: string[];   // named data sources the slice may read ([] = none beyond the repo)
  checkIds: string[];
  owner: string;           // decision owner
  /** Requirement ids this slice declares it covers. Present only when the map opts in to the requirements ledger (`ProjectMap.requirements`). */
  covers?: string[];
}

export interface ApprovalRef { approvalId: string; approver: string; planRevision: number; at: Iso }

/** The owner-approved project map (PRD s5 "Project map"). Lives in the repo. */
export interface ProjectMap {
  projectId: string;
  revision: number;        // increments when outcome, acceptance, slices or gates change
  job: Job;
  size: Size;
  outcome: string;
  constraints: string[];
  trustBoundaries: string[];
  acceptance: AcceptanceItem[];
  slices: Slice[];
  approval: ApprovalRef | null;  // null = proposal only
  /**
   * Opt-in to the requirements ledger: the repo-relative path of the requirements file. It lives in the map so that it is part of the plan's
   * content digest: removing or changing it voids the plan approval. Absent: the project does not use the ledger and nothing changes.
   */
  requirements?: { file: string };
}

/** Owner-configured check command (AF-016). Never a shell string; command + args. */
export interface CheckDefinition {
  id: string;
  kind: 'test' | 'lint' | 'typecheck' | 'build' | 'ci' | 'judge' | 'custom';
  command: string;
  args: string[];
  cwd?: string;            // repo-relative
  timeoutMs: number;
  required: boolean;
  /** Check files/fixtures that, when changed by the maker, must be flagged (AF-017). */
  guardPaths?: string[];
  /** Only for kind 'ci' (AF-022): the provider and workflow the result must come from, and how old a pass may be. Absent: any workflow, 24h. */
  ci?: { provider: string; workflow?: string; maxAgeMs?: number };
  /**
   * Only for kind 'judge' (src/judge): the id of the owner-approved hidden-test suite (kept in the private state directory, never in the repository) that
   * judges the candidate in an offline room. A judge check runs no command: `command` is the fixed placeholder `JUDGE_COMMAND` and `args` is empty.
   */
  judge?: { suiteId: string };
}

/** The `command` a judge check carries. It is not an executable (it holds a colon), so nothing can ever start it. */
export const JUDGE_COMMAND = 'arcfactory:judge';

/** Project policy from `.arcfactory/project.json` (recipe). */
export interface ProjectPolicy {
  projectId: string;
  arcstackVersion: string;           // pinned supported arcStack version
  checks: CheckDefinition[];
  maxAttempts: number;               // repair cap, default 3
  maxRepeatedFindings: number;       // identical-finding cap, default 2
  sliceWallClockMs: number;
  allowPush: boolean;                // default false: local-first
  allowDraftPr: boolean;             // default false
  exportDestinations: string[];      // approved destination paths for proof packets
  includeInPacket: string[];         // explicit extra items the project policy lets packets include
  /** The owner-configured process that serves arcStack role invocations over the bridge (command + args, never a shell string). */
  runner?: { command: string; args: string[]; timeoutMs?: number };
  /** The named person who may authorize release (AF-035). Absent or blank: nobody is named, and no sheet claims otherwise. */
  releaseAuthority?: string;
  /**
   * What kind of repository this is (WP5). `internal`, `client` and `public` make a current passing boundary receipt a precondition of every
   * maker launch; `fictional` and absent ("undeclared") do not, for a guided run. Autonomous mode always needs the receipt.
   */
  repositoryClass?: RepositoryClass;
  /** Bytes of context a role's slice pack may take (`PACK_BUDGET`: 2048 to 262144, default 16384). Binding sections that do not fit are an error, never cut. */
  contextBudgetBytes?: number;
  /** Optional owner cap, in USD, on the estimated model spend of one run. The controller stops before the next role call once the recorded spend reaches it. Absent: no run-level cap. */
  maxSpendUsd?: number;
}

/** Bounds on a slice pack's byte budget (src/pack). A project sets `contextBudgetBytes` in `.arcfactory/project.json`; the CLI takes `--bytes`. */
export const PACK_BUDGET = { min: 2048, default: 16384, max: 262144 } as const;

export type RepositoryClass = 'fictional' | 'internal' | 'client' | 'public';

/** Exact code identity for a slice attempt. */
export interface Candidate {
  sliceId: string;
  attempt: number;
  base: Sha;
  head: Sha;
  changedPaths: string[];
  capturedAt: Iso;
}

export type ReceiptCause =
  | 'exit_nonzero' | 'timeout' | 'spawn_error' | 'malformed_result'
  | 'ci_pending' | 'ci_unreachable' | 'ci_wrong_revision' | 'ci_identity_mismatch' | 'ci_stale' | 'not_run'
  | 'judge_fail' | 'judge_could_not_check' | 'judge_suite_not_approved';

/**
 * What a judge receipt (kind 'judge') is bound to besides the candidate head: the exact suite content, the judge image and the verdict. A judge receipt
 * without it is unbound and never evidence. It carries requirement ids and coarse categories only: never a test id, file name, source line or output,
 * because the repair loop copies receipt text into the maker's brief.
 */
export interface JudgeBinding {
  suiteId: string;
  /** Content digest of the suite that ran (src/judge/suite.ts). Readiness compares it with the digest the owner approved. */
  suiteDigest: string;
  /** The judge image id (`sha256:...`) the verdict was produced in. */
  imageId: string;
  /** `could_not_check` is its own answer: the receipt's state is then `blocked`, never `pass`. */
  verdict: 'pass' | 'fail' | 'could_not_check';
  /** Fixed vocabulary (src/judge/provider.ts) for a `could_not_check`; null otherwise. */
  reasonCode: string | null;
  /** The requirement ids the suite is evidence for. */
  requirements: string[];
  /** For a `fail`: the requirements not met and why, coarsely. */
  unmet: { requirementId: string; failureCategory: string }[];
}

/** PRD s5 "Check receipt": observed by the controller or a validated CI provider. */
export interface CheckReceipt {
  id: string;
  checkId: string;
  definitionDigest: string;   // sha256 of canonical CheckDefinition
  candidateHead: Sha;
  /** Commands run in a pristine export of exactly this head; a receipt whose value differs from candidateHead is never evidence. */
  materializedHead?: Sha;
  state: 'pass' | 'fail' | 'blocked';
  cause?: ReceiptCause;
  exitCode: number | null;
  durationMs: number;
  environment: { platform: string; node: string; cwd: string };
  startedAt: Iso;
  outputDigest: string;       // sha256 of the full captured output
  outputExcerpt: string;      // bounded (<= 4000 chars), already redacted
  /** Only on a receipt of a check of kind 'judge'. */
  judge?: JudgeBinding;
}

export interface CheckerFinding {
  id: string;
  severity: 'blocker' | 'major' | 'minor';
  summary: string;
  assertion: string;          // the exact failed assertion
  reproduction: string;       // reproducible steps/command
  acceptanceId?: string;
}

/**
 * N7: one flagged path's review, as a checker reports it: a finding, or an explicit "reviewed, no issue", with lines quoted from the
 * candidate's own diff for that path (with or without the leading `+`/`-`). The controller verifies every line (checks/review.ts).
 */
export interface ReviewEntry {
  path: string;
  disposition: 'finding' | 'no_issue';
  excerpt: string[];
  note?: string;
}

/** What the controller established about a flagged candidate's review (N7). Advisory evidence that the checker read the change, not a boundary. */
export interface GuardReviewOutcome {
  /** The guard-review digest was echoed exactly: an acknowledgement only, not evidence of review. */
  acknowledged: boolean;
  /** Every flagged path carries entries whose excerpts are real changed lines of that path's diff. */
  evidenceVerified: boolean;
  /** The synthetic canary (briefed to the checker only) was reported as a finding. */
  canaryReported: boolean;
  /** Flagged paths the controller required evidence for. */
  paths: string[];
  /** Precise reasons the review is not accepted; empty when it is. Never contains checker-supplied text or the canary's path. */
  problems: string[];
}

/** Fresh-context checker output (AF-018). */
export interface CheckerResult {
  candidateHead: Sha;
  contextId: string;          // checker context id; must differ from every maker context id
  verdict: 'pass' | 'fail' | 'blocked';
  findings: CheckerFinding[];
  blockedReason?: string;
  /** The guard-review digest the checker echoed back (D7). Present only when the candidate was guard-flagged and the checker acknowledged exactly those flags. */
  guardReviewDigest?: string;
  /** N7: the controller's verification of the checker's review evidence. Present only when the candidate was guard-flagged. */
  guardReview?: GuardReviewOutcome;
}

/** AF-026: an approval is bound to one action, target, scope and exact candidate, and expires. */
export interface Approval {
  id: string;
  approver: string;
  action: string;             // e.g. "open_draft_pr", "export_packet", "approve_plan"
  target: string;             // e.g. destination path, remote ref
  scope: string;              // e.g. "slice:S1"
  candidateHead?: Sha;
  planRevision?: number;
  runId: string;
  grantedAt: Iso;
  expiresAt: Iso;
}

/** Actions that never auto-approve, regardless of mode (AF-027). */
export const HUMAN_ONLY_ACTIONS = [
  'merge', 'deploy', 'production_exposure', 'payment', 'credential_change', 'destructive', 'external_message',
] as const;

export type SliceLabel =
  | 'not_started' | 'in_progress' | 'blocked' | 'ready_for_owner_review' | 'stale';
// accepted / merged / deployed / live are NOT arcFactory labels: they need separate evidence and authorities.

export type EventType =
  | 'run.started' | 'run.finished' | 'run.cancelled'
  | 'plan.proposed' | 'plan.approved' | 'plan.invalidated' | 'requirements.approved' | 'judge.suite.approved'
  | 'slice.admitted' | 'slice.frozen' | 'slice.label'
  | 'effect.intended' | 'effect.confirmed' | 'effect.unknown'
  | 'role.invoked' | 'role.result'
  | 'candidate.captured' | 'candidate.invalidated'
  | 'check.receipt' | 'checker.result' | 'repair.requested'
  | 'approval.granted' | 'approval.refused' | 'approval.waiting'
  | 'decision.queued' | 'assumption.recorded'
  | 'packet.generated' | 'packet.exported' | 'release.presented'
  | 'lock.acquired' | 'lock.released' | 'key.created' | 'signing.key.created' | 'signing.scheme.selected' | 'boundary.receipt' | 'pack.built' | 'note' | 'owner.note' | 'role.usage';

/** One line of the private, append-only run log (ADR-001). */
export interface RunEvent {
  seq: number;                // assigned by the store, 1-based, gap-free
  ts: Iso;
  type: EventType;
  runId: string;
  sliceId?: string;
  attempt?: number;
  idempotencyKey?: string;    // required on effect.* events
  data: Record<string, unknown>;
}

/** Injected so tests are deterministic. */
export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };

export type StopReason =
  | 'ready' | 'blocked' | 'max_attempts' | 'repeated_finding' | 'wall_clock'
  | 'cancelled' | 'gate_open' | 'plan_not_approved' | 'requirements_not_approved' | 'boundary_not_verified' | 'scope_unresolved' | 'pack_budget_too_small';

/**
 * Payload contract for `RunEvent.data`, per event type. Producers (controller, recovery) MUST emit
 * these shapes; consumers (status, packet, recovery) rely on them. Extra keys are allowed.
 */
export interface EventDataShapes {
  'candidate.captured': { base: Sha; head: Sha; changedPaths?: string[] };
  'candidate.invalidated': { head: Sha; reason?: string };
  'check.receipt': CheckReceipt;
  'checker.result': { verdict: CheckerResult['verdict']; candidateHead: Sha; contextId?: string };
  'slice.label': { label: SliceLabel; reason?: string };
  /** An owner decision waiting to be made. `id` is unique per run. */
  'decision.queued': { id: string; question: string; owner?: string };
  'approval.waiting': { id: string; action: string; target: string; owner?: string };
  /** Resolution: approval.granted / approval.refused with the same `id`, or any event with `data.resolves = id`. */
  'approval.granted': { id: string; approvalId?: string };
  'approval.refused': { id: string; reason?: string };
  /**
   * arcFactory (`arcfactory init`) created the project's approval key. `fingerprint` is the first 16 hex characters of SHA-256 over
   * the raw key bytes, never the key. The ledger honours approvals only while the key on disk has a fingerprint recorded here (N10).
   */
  'key.created': { fingerprint: string; createdBy: 'arcfactory'; createdAt: Iso; rotatedFrom?: string };
  /** `arcfactory keys init` created the project's Ed25519 signing key (public facts only; src/domain/signingScheme.ts). A key is honoured only while it has a record here. */
  'signing.key.created': { keyId: string; mode: 'dpapi' | 'keychain' | 'acl'; createdBy: 'arcfactory'; createdAt: Iso };
  /** `arcfactory keys select` chose which scheme NEW approvals use. Signed with the Ed25519 key (`selectionMac`); `ordinal` is the place in the sequence of selections. */
  'signing.scheme.selected': { scheme: 'hmac' | 'ed25519'; ordinal: number; keyId: string; at: Iso; selectionMac: string };
  /**
   * A signed record that `arcfactory boundary-check` measured one maker runner configuration (src/boundary/receipt.ts): the runner digest, a
   * verdict per probe, the overall result and the period it is valid for. Every field is covered by `receiptMac`. Only a `passing` result
   * measured exactly this configuration, on a fictional fixture; it is evidence that the measurement was made, not a boundary.
   */
  /**
   * One slice pack was built for one role invocation (src/pack). Sizes and ids only, never the text, so the log shows what the role was
   * given without copying it. `digest` is the sha256 of the exact text written into the role's brief.
   */
  'pack.built': { role: 'maker' | 'checker' | 'repair'; sliceId: string; attempt: number; budget: number; bytes: number; digest: string; binding: number; optionalIncluded: number; omitted: string[] };
  'boundary.receipt': { format: 1; projectId: string; runnerDigest: string; result: 'passing' | 'failed' | 'inconclusive'; probes: Array<{ id: string; verdict: string }>; checkedAt: Iso; validUntil: Iso; validityMs: number; platform: string; nodeVersion: string; fixture: 'fictional'; note: string; receiptMac: string };
}
