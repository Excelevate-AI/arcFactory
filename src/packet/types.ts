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
  reproduction: string[];
  /** Redaction options; emails are masked only when `emails` is true. */
  redaction?: { emails?: boolean };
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
