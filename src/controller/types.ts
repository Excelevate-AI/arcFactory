import type { RoleRunner } from '../bridge/index.ts';
import type { RunStore, WriterLock } from '../store/index.ts';
import type {
  Approval, Candidate, CheckDefinition, CheckReceipt, CheckerFinding, CheckerResult, Clock, Mode, ProjectMap,
  ProjectPolicy, Sha, SliceLabel, StopReason,
} from '../domain/types.ts';
import type { ReadinessResult } from '../readiness/index.ts';
import type { PlanApprovalRecord } from '../policy/index.ts';
import type { BoundaryEvidence } from '../boundary/enforce.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import type { JudgeProvider } from '../judge/provider.ts';
import type { JudgeSuiteEvidence } from '../judge/evidence.ts';

/** The CI seam (a true external system). `result` returns the provider's raw, untrusted answer for a head. */
export interface CiProvider {
  readonly name: string;
  /** `opts.signal` aborts when the controller's deadline passes; a provider should stop waiting then. */
  result(head: Sha, def: CheckDefinition, opts?: { signal?: AbortSignal }): Promise<unknown>;
}

/** Source of run and invocation ids. Inject a deterministic one in tests. */
export interface IdSource { next(kind: string): string }

/** A decision only a human can make: a missing scope item or an approval for one exact action. */
export interface DecisionItem {
  id: string;
  kind: 'decision' | 'approval';
  action: string;
  target: string;
  scope: string;
  runId: string;
  sliceId: string;
  candidateHead?: Sha;
  planRevision?: number;
  humanOnly: boolean;
  summary: string;
  reason: string;
}

/**
 * Crash-injection seam (AF-024 fault tests). The controller calls `boundary` right after each external write or
 * evidence append, where a hard kill is hardest to recover from. Production wires nothing, so it is a no-op.
 */
export interface ControllerHooks {
  boundary(name: string, info?: Record<string, unknown>): void | Promise<void>;
}

export interface ControllerDeps {
  repoRoot: string;
  /** Private run state: events, workspaces, briefs, staged packets. Must be outside the repo. */
  stateDir: string;
  /** Opened from `stateDir` when absent. */
  store?: RunStore;
  policy: ProjectPolicy;
  map: ProjectMap;
  runner: RoleRunner;
  clock: Clock;
  mode: Mode;
  ci?: CiProvider;
  ids?: IdSource;
  signal?: AbortSignal;
  /**
   * Whether an approval is one a human really recorded (see policy `ApprovalLedger.isAuthentic`). Passed into every decision so
   * `verifyApproval` rejects anything else as `bad_signature`. Omit only when the approvals come from trusted code.
   */
  isAuthentic?: (approval: Approval) => boolean;
  /**
   * The signed plan approvals the run log holds (`ApprovalLedger.planApprovals`). A Product map launches a maker only when one
   * of these is for exactly this map revision and content (N12). Absent means none: the `approval` block in map.json is display only.
   */
  planApprovals?: readonly PlanApprovalRecord[];
  /**
   * What the project log says about this exact runner configuration (`boundary/enforce.gatherBoundary`: a verified, current, passing
   * receipt, or the one reason there is none). Whether a run NEEDS a receipt is decided here from `mode` and `policy.repositoryClass`,
   * never by the caller: autonomous mode always does, guided mode does for an internal, client or public repository. When it does and
   * this is absent or not verified, admission refuses before any workspace or maker exists (ADR-004 conditions 2 and 3). Absent means
   * "not supplied", exactly as an absent `planApprovals` means none. It is a measurement of one configuration, not a boundary.
   */
  boundary?: BoundaryEvidence;
  /**
   * What the project's files and signed records say about the requirements ledger (`requirements/evidence.gatherRequirements`). Whether the run
   * NEEDS it is decided here from `map.requirements`, never by the caller: a map that opts in launches a maker only with approved evidence.
   * Absent means "not supplied" and, for a map that opts in, refuses at admission (fail closed), exactly as an absent `boundary` does.
   * Evidence about a ledger the map does not use is ignored. It proves the owner approved the text and the coverage declarations, not that the checks test them.
   */
  requirements?: RequirementsEvidence;
  /** The hidden-test judge seam (src/judge), like `ci`. Absent means a judge check cannot be checked: `could_not_check`, never a pass. */
  judge?: JudgeProvider;
  /**
   * What the private state directory and the signed records say about each hidden suite a judge check names (`judge/evidence.gatherJudgeSuite`), by suite id.
   * A judge check runs only for a suite whose evidence is `approved`; the controller still reloads the suite and requires the digest it approved.
   * Absent or missing an entry means not approved (fail closed).
   */
  judgeSuites?: Record<string, JudgeSuiteEvidence>;
  onDecisionQueued?(item: DecisionItem): void;
  hooks?: ControllerHooks;
}

/**
 * Set by recovery when `runSlice` continues an existing run instead of starting one: no second `run.started`,
 * the writer lock recovery already holds is reused, and the run's original start time keeps the wall clock honest.
 */
export interface ResumePlan {
  lock?: WriterLock;
  /** When the run first started: the slice wall clock keeps counting from here. */
  startedAt?: string;
  /** The base and scope digest recorded at `slice.frozen`; absent when the run died before freezing. */
  frozen?: { base: Sha; digest: string };
  /** The attempt to continue. Attempt numbering never restarts. */
  attempt?: number;
  /** The attempt's worktree was reconciled and is in place on the frozen base: do not create it again. */
  workspaceReady?: boolean;
  /** Every maker context id already used in this run, so a checker can never be mistaken for one of them. */
  makerContextIds?: string[];
  /** The maker already returned ok for this attempt: capture its work instead of invoking it again. */
  maker?: { contextId: string; reportedHead: Sha };
  /** The worktree changed after capture and the candidate was invalidated: the new capture is not compared with the maker's reported head. */
  recapture?: boolean;
  /** The candidate captured for this attempt, verified to still be exactly what is in the worktree. */
  candidate?: Candidate;
  /** Receipts already on record for the run. A receipt for the current head and definition is reused, never re-run. */
  receipts?: CheckReceipt[];
  /** The repair input the previous attempt's failure produced, for this attempt's maker. */
  repair?: Record<string, unknown>;
  /** Fingerprints of every finding already sent back to a maker, so the repeated-finding cap keeps counting. */
  sightings?: string[];
  /** The checker result already on record, if any. */
  checkerResult?: CheckerResult | null;
}

export interface SliceRunInput {
  sliceId: string;
  runId?: string;
  resume?: ResumePlan;
  /** Human approvals only. The controller never creates one. */
  approvals?: Approval[];
  doneSliceIds?: string[];
}

export interface RunOutcome {
  runId: string;
  sliceId: string;
  label: SliceLabel;
  readiness: ReadinessResult;
  candidate: Candidate | null;
  receipts: CheckReceipt[];
  checkerResult: CheckerResult | null;
  attempts: number;
  stopReason?: StopReason;
  /** Why the run stopped, in plain words (admission refusals, violations, readiness reasons). */
  reasons: string[];
  /** Findings still unresolved when the run stopped (preserved when a cap stops the loop). */
  findings: CheckerFinding[];
  waiting: DecisionItem[];
  assumptions: string[];
  guard: { flagged: boolean; paths: string[]; weakened: string[] };
  /** Directory of the private staged packet, when a candidate existed. */
  packet?: { dir: string; files: string[] };
  fiveLineReport: string[];
  /** True whenever the runner is a labelled simulation: nothing here may be called observed. */
  simulated: boolean;
  /** Present on cancellation: children that may still be running and the workspace to reconcile. */
  cancellation?: { mightStillBeRunning: string[]; workspace: string | null };
  events: number;
}
