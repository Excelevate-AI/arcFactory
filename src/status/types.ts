import type { BoundaryEvidence } from '../boundary/enforce.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import type { JudgeSuiteEvidence } from '../judge/evidence.ts';
import type { Approval, CheckState, Iso, ProjectMap, ProjectPolicy, RunEvent, SliceLabel } from '../domain/types.ts';

/** What the caller knows about linked artifacts on disk. Keys: a repo path, `receipt:<receipt id>` or `event:<seq>`. */
export type SourceTimes = Record<string, { available: boolean; at?: Iso }>;

export interface StatusInput {
  map: ProjectMap | null;
  policy: ProjectPolicy;
  /** The run events of the private log, already validated by the store. Order is not assumed; `seq` is. */
  events: readonly RunEvent[];
  now: Iso;
  sourceTimes?: SourceTimes;
  /**
   * Verifies the signature of an approval read from the log (`store.openApprovalVerifier`). When supplied, an approval.granted
   * without a valid one neither settles a waiting item nor counts, and is reported in `warnings` as bad_signature.
   * Absent: the events are trusted as they are (library callers and tests); the CLI always supplies it.
   */
  signatureCheck?: (approval: Approval, mac: unknown, signed?: unknown) => boolean;
  /** Result of `evaluateReadiness` for the current slice, when the caller computed it. */
  readiness?: { state: 'ready_for_owner_review' | 'not_ready'; reasons: string[] };
  /**
   * What the project log says about the runner this project would use (`boundary/enforce.gatherBoundary`). Absent: the caller did not look, and
   * the status says "not verified" rather than staying silent.
   */
  boundary?: BoundaryEvidence;
  /**
   * What the project says about the requirements ledger (`requirements/evidence.gatherRequirements`). Only read when the map opts in; absent for a
   * map that opts in is shown as "not checked", never as approved.
   */
  requirements?: RequirementsEvidence;
  /** What the project says about each hidden judge suite, by suite id. A judge pass without an approved matching suite is shown as stale, never green. */
  judgeSuites?: Record<string, JudgeSuiteEvidence>;
}

/** `unavailable` is shown for a check whose receipt file/record is gone; it is never green. */
export type CheckView = CheckState | 'unavailable';

export interface StatusModel {
  schema: 'arcfactory.status/1';
  projectId: string;
  outcome: {
    text: string | null;
    planRevision: number | null;
    approval: { state: 'approved' | 'proposal' | 'missing'; approver: string | null; approvedRevision: number | null };
    source: string;
    unavailable: boolean;
  };
  slices: {
    current: { id: string; title: string; label: SliceLabel; run: 'running' | 'finished' | 'cancelled' | 'not_started'; source: string; covers?: string[] } | null;
    next: { id: string; title: string; blockedBy: string | null; covers?: string[] } | null;
    doneIds: string[];
  };
  candidate: {
    state: 'none' | 'current' | 'invalidated';
    attempt: number | null;
    base: string | null;
    head: string | null;
    /** Earlier heads of this slice whose evidence no longer counts. */
    supersededHeads: string[];
    source: string;
  };
  checks: { id: string; state: CheckView; observedAt: Iso | null; cause: string | null; source: string }[];
  checker: { state: 'none' | 'pass' | 'fail' | 'blocked' | 'stale'; source: string };
  ready: { claim: 'ready_for_owner_review' | 'not_ready' | 'withdrawn'; reasons: string[] };
  waiting: { id: string; kind: 'decision' | 'approval'; text: string; owner: string; source: string }[];
  blocked: { kind: 'effect'; what: string; text: string; key: string; source: string }[];
  next: { owner: string; action: string; source: string };
  /** ADR-004: whether the maker runner was measured, and when that is required. Never absent from the screen. */
  boundary: { verified: boolean; reason: string | null; line: string; required: string; source: string };
  /** Present only when the map opts in to the requirements ledger. Says what the owner approved and what that does not prove. */
  requirements?: {
    state: 'approved' | 'not_approved' | 'stale' | 'forged' | 'problems' | 'unreadable' | 'not_checked';
    path: string;
    counts: { requirements: number; covered: number; proved: number } | null;
    approver: string | null;
    /** First 12 hex characters of the digest of the current requirements content, or null when it could not be read. */
    digest: string | null;
    line: string;
    key: string;
    source: string;
  };
  sourceTime: {
    latestEventAt: Iso | null;
    latestEventSeq: number | null;
    checkedAt: Iso;
    sources: { source: string; available: boolean; at: Iso | null }[];
  };
  warnings: string[];
}

export interface RenderOptions { width?: number }
