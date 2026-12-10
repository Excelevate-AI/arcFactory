import type {
  Candidate, CheckReceipt, CheckerResult, Iso, ProjectMap, ProjectPolicy, Sha, Slice,
} from '../domain/types.ts';

export interface SourceRef {
  kind: 'map' | 'receipt' | 'checker' | 'git' | 'event';
  /** Repo-relative path or an id. Never an absolute local path. */
  ref: string;
  digest?: string;
  checkedAt: Iso;
}

export interface SourceCheck { unavailable: SourceRef[]; stale: SourceRef[]; ok: SourceRef[] }

export interface Readiness { state: 'ready_for_owner_review' | 'not_ready'; reasons: string[] }

export interface BuildPacketInput {
  map: ProjectMap;
  slice: Slice;
  policy: ProjectPolicy;
  candidate: Candidate;
  receipts: CheckReceipt[];
  checkerResult: CheckerResult | null;
  readiness: Readiness;
  pendingApprovals: { action: string; target: string }[];
  knownGaps: string[];
  generatedAt: Iso;
  sources: SourceRef[];
  /** Result of verifySources(). When absent the sources are shown as "unverified". */
  sourceCheck?: SourceCheck;
  simulated?: boolean;
  /** Whether the maker runner's containment was measured (ADR-004). Absent: stated as NOT VERIFIED, never left out. */
  boundary?: PacketBoundaryInput;
  /**
   * The requirements ledger, when the map opts in (`map.requirements`). Absent for an opted-in map is stated as NOT APPROVED, never left out;
   * for a map that does not opt in it is ignored and the packet has no requirements block at all.
   */
  requirements?: PacketRequirementsInput;
  /** The hidden-test judge checks of the slice (kind 'judge'), when there are any. Absent otherwise, so a project without them has the packet it always had. */
  judge?: PacketJudgeInput;
  /**
   * Checks of the slice that did not run at all on this candidate (an optional check left out, a required one with no receipt), as the controller knows them.
   * Each becomes a "Not checked" line; none is ever shown as checked. Absent: nothing beyond what the receipts say.
   */
  unrunChecks?: { checkId: string; why: string }[];
  reproduction: string[];
  /** Redaction options; emails are masked only when `emails` is true. */
  redaction?: { emails?: boolean };
}

/**
 * ADR-004: what the controller knew about the boundary of the runner that produced this candidate. Structurally the controller's
 * `BoundaryEvidence`; defined here so the packet module stays free of the boundary module. A packet built without it says NOT VERIFIED.
 */
export type PacketBoundaryInput =
  | { verified: true; receiptId: string; seq: number; runnerDigest: string; checkedAt: Iso; validUntil: Iso; simulated: boolean }
  | { verified: false; reason: string; detail?: string };

/** Structurally what the controller knows from `RequirementsEvidence`; defined here so the packet module stays free of the requirements module. */
export type PacketRequirementsInput =
  | {
    approved: true; path: string; digest: string; approver: string; approvalId: string; at: Iso; seq: number;
    /** The whole approved ledger; the packet quotes only the ones the slice declares in `covers`. */
    requirements: { id: string; kind: string; text: string }[];
  }
  | { approved: false; reason: string };

/**
 * What the controller knows about each judge check of the slice, as the packet may show it: requirement ids, coarse categories and digests, never a test id,
 * file name, source line or output (the tests are hidden from the maker and the packet is maker-visible once exported). Structurally the controller's view.
 */
export interface PacketJudgeInput {
  checks: {
    checkId: string;
    suiteId: string;
    /** The suite digest the receipt is bound to (full hex), or null when there is no receipt. */
    suiteDigest: string | null;
    imageId: string | null;
    /** `pass` only when readiness accepted the receipt as bound to the approved suite and image. */
    state: 'pass' | 'fail' | 'could_not_check' | 'not_run' | 'STALE';
    requirements: string[];
    reasonCode: string | null;
    unmet: { requirementId: string; failureCategory: string }[];
  }[];
}

export interface Manifest {
  projectId: string;
  files: { path: string; digest: string; bytes: number; redactions: number }[];
  redactions: { kind: string; count: number }[];
  excluded: string[];
}

/** `STALE` and `UNAVAILABLE` are never green. */
export type EvidenceState = 'pass' | 'fail' | 'blocked' | 'planned' | 'STALE' | 'UNAVAILABLE';
export type SourceState = 'ok' | 'STALE' | 'UNAVAILABLE' | 'unverified';

export interface AcceptanceRow {
  id: string;
  text: string;
  checkId: string | null;
  state: EvidenceState;
  findingIds: string[];
  source: string;
}

export interface ReceiptRow {
  id: string;
  checkId: string;
  state: EvidenceState;
  cause: string | null;
  exitCode: number | null;
  durationMs: number;
  startedAt: Iso;
  candidateHead: Sha;
  outputDigest: string;
  outputExcerpt: string;
  environment: { platform: string; node: string; cwd?: string };
  source: string;
}

export interface FindingRow {
  id: string;
  severity: 'blocker' | 'major' | 'minor';
  acceptanceId: string | null;
  summary: string;
  assertion: string;
  reproduction: string;
}

export interface CheckerRow {
  contextId: string;
  candidateHead: Sha;
  verdict: 'pass' | 'fail' | 'blocked' | 'STALE' | 'UNAVAILABLE';
  blockedReason: string | null;
  findings: FindingRow[];
  source: string;
}

export interface SourceRow { kind: SourceRef['kind']; ref: string; digest: string | null; checkedAt: Iso; state: SourceState }

export interface BoundaryRow {
  verified: boolean;
  /** The sentence the packet prints. */
  line: string;
  /** Why it is not verified (`none`, `expired`, `digest_mismatch`, ...); null when verified. */
  reason: string | null;
  receiptId: string | null;
  /** First 12 hex characters of the runner configuration digest the receipt is bound to. */
  runnerDigest: string | null;
  checkedAt: Iso | null;
  validUntil: Iso | null;
  /** The measured runner was a scripted test double. */
  simulated: boolean;
  /** Where the receipt is recorded (a `boundary.receipt` event of the project log), or why there is none. */
  source: string;
}

export interface RequirementsRow {
  state: 'approved' | 'not_approved';
  /** The sentence the packet prints. */
  line: string;
  /** The ids the slice declares in `covers`. */
  declared: string[];
  /** The declared requirements with their approved text; empty unless the ledger is approved. */
  covered: { id: string; kind: string; text: string }[];
  path: string | null;
  /** First 12 hex characters of the requirements digest the owner's approval is bound to. */
  digest: string | null;
  approver: string | null;
  approvalId: string | null;
  approvedAt: Iso | null;
  /** Where the approval is recorded (a `requirements.approved` event of the project log), or why there is none. */
  source: string;
}

export interface JudgeRow {
  /** The sentence the packet prints. */
  line: string;
  checks: {
    checkId: string;
    suiteId: string;
    state: 'pass' | 'fail' | 'could_not_check' | 'not_run' | 'STALE';
    /** The requirement ids the approved hidden suite is labelled with. */
    requirements: string[];
    /** First 12 hex characters of the suite digest the verdict is bound to. */
    suiteDigest: string | null;
    /** First 12 hex characters of the judge image id. */
    imageId: string | null;
    reasonCode: string | null;
    unmet: { requirementId: string; failureCategory: string }[];
  }[];
  /** Requirement ids a judge PASS covers on this candidate. */
  judgedRequirements: string[];
  /** One line per judge check that did not give a pass: what was NOT checked and why. */
  notChecked: string[];
}

/** One thing that actually ran on this candidate, and what it said. Never a check that was blocked, stale, unavailable or not run. */
export interface CheckedRow {
  /** `check`, `judge`, `checker`, `boundary`, `requirements` or `sources`. */
  kind: 'check' | 'judge' | 'checker' | 'boundary' | 'requirements' | 'sources';
  /** What was checked, in plain words. */
  what: string;
  /** The result, in plain words (`pass`, `fail`, `verified`, ...). A failure is listed here: it ran. */
  result: string;
  source: string;
}

/** One thing that did not run, or ran and could not give an answer, and why. */
export interface NotCheckedRow {
  kind: CheckedRow['kind'] | 'acceptance';
  what: string;
  /** `could_not_check`, `blocked`, `not_run`, `stale`, `unavailable`, `unverified`, `not_approved` or `not_mapped`. */
  state: 'could_not_check' | 'blocked' | 'not_run' | 'stale' | 'unavailable' | 'unverified' | 'not_approved' | 'not_mapped';
  /** Plain words: why it is not checked. */
  why: string;
}

export interface PacketJson {
  schema: 'arcfactory.proof-packet/1';
  status: 'ready_for_owner_review' | 'not_ready';
  statusLine: string;
  reasons: string[];
  simulated: boolean;
  projectId: string;
  planRevision: number;
  outcome: string;
  slice: { id: string; title: string; goal: string };
  candidate: { attempt: number; base: Sha; head: Sha; changedPaths: string[]; capturedAt: Iso };
  /** State of the plan and candidate-identity claims, from their sources. */
  claims: { plan: SourceState; planSource: string; candidate: SourceState; candidateSource: string };
  generatedAt: Iso;
  checksObservedAt: Iso | null;
  sourcesCheckedAt: Iso | null;
  acceptance: AcceptanceRow[];
  receipts: ReceiptRow[];
  checker: CheckerRow | null;
  /** What ran on this candidate and what it said. Together with `notChecked` it is the top-level "Checked / Not checked" pair; the two never share an item. */
  checked: CheckedRow[];
  /** Everything that did not run or ended could_not_check, blocked, stale or unavailable. An item is never moved here from `checked` or the other way. */
  notChecked: NotCheckedRow[];
  /** The boundary state in plain words. Always present: an unverified boundary is stated, not omitted (ADR-004). */
  boundary: BoundaryRow;
  /** Present only when the map opts in to the requirements ledger; absent otherwise, so a project without it has the packet it always had. */
  requirements?: RequirementsRow;
  /** Present only when the slice has a judge check. */
  judge?: JudgeRow;
  knownGaps: string[];
  pendingApprovals: { action: string; target: string }[];
  reproduction: string[];
  sources: SourceRow[];
  /** Only present when the project policy names the item in includeInPacket. */
  trustBoundaries?: string[];
  allowedData?: string[];
  excluded: string[];
  redactions: { kind: string; count: number }[];
}

export interface Packet { markdown: string; json: PacketJson; manifest: Manifest }
