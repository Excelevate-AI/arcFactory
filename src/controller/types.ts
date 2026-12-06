import type { RoleRunner } from '../bridge/index.ts';
import type { RunStore } from '../store/index.ts';
import type {
  Approval, Candidate, CheckDefinition, CheckReceipt, CheckerFinding, CheckerResult, Clock, Mode, ProjectMap,
  ProjectPolicy, Sha, SliceLabel,
} from '../domain/types.ts';
import type { ReadinessResult } from '../readiness/index.ts';

/** The CI seam (a true external system). `result` returns the provider's raw, untrusted answer for a head. */
export interface CiProvider {
  readonly name: string;
  result(head: Sha, def: CheckDefinition): Promise<unknown>;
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
  onDecisionQueued?(item: DecisionItem): void;
}

export interface SliceRunInput {
  sliceId: string;
  runId?: string;
  /** Human approvals only. The controller never creates one. */
  approvals?: Approval[];
  doneSliceIds?: string[];
}

export type StopReason =
  | 'ready' | 'blocked' | 'max_attempts' | 'repeated_finding' | 'wall_clock' | 'cancelled'
  | 'gate_open' | 'plan_not_approved' | 'scope_unresolved';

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
