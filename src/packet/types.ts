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
  generatedAt: Iso;
  checksObservedAt: Iso | null;
  sourcesCheckedAt: Iso | null;
}

export interface Packet { markdown: string; json: PacketJson; manifest: Manifest }
