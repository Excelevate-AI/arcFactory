import type { Iso, ProjectMap, ProjectPolicy, RunEvent, Sha } from '../domain/types.ts';
import type { CheckView, SourceTimes, StatusInput } from '../status/index.ts';

export interface ReleaseSheetInput {
  map: ProjectMap | null;
  policy: ProjectPolicy;
  /** The run events of the private log, already validated by the store. */
  events: readonly RunEvent[];
  now: Iso;
  /** The slice to present; default: the slice the latest run admitted. */
  sliceId?: string;
  sourceTimes?: SourceTimes;
  signatureCheck?: StatusInput['signatureCheck'];
  /** Refs of the form refs/arcfactory/<run>/..., with the commit each points at. The sheet names the ones that pin the candidate head. */
  privateRefs?: readonly { ref: string; sha: Sha }[];
}

export interface ReleaseSheet {
  schema: 'arcfactory.release/1';
  projectId: string;
  sliceId: string | null;
  /** The run that admitted the slice (the run a release.presented event is filed under). */
  runId: string | null;
  /** False: the sheet is withdrawn like the ready claim, and `reasons` say why. */
  presentable: boolean;
  reasons: string[];
  candidate: { base: Sha; head: Sha; planRevision: number | null; planApprover: string | null } | null;
  checks: { id: string; state: CheckView; observedAt: Iso | null }[];
  /** Everything not shown to have passed on this exact candidate. */
  gaps: string[];
  recovery: { baseSha: Sha | null; candidateHead: Sha | null; privateRef: string | null; packetDir: string | null };
  authority: { named: boolean; name: string | null };
  statements: string[];
}
