import type { BoundaryEvidence } from '../boundary/enforce.ts';
import type { KeyTrust } from '../domain/keyTrust.ts';
import type { Iso, ProjectMap, ProjectPolicy, RunEvent, Size } from '../domain/types.ts';
import type { JudgeSuiteEvidence } from '../judge/evidence.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import type { SignatureCheck } from '../policy/index.ts';
import type { SourceTimes } from '../status/index.ts';
import type { IconShape, Placement, StationInfo, Tone } from './stations.ts';

/** What the floor is built from: only what the existing readers already return. Nothing here is read from disk by the model. */
export interface FloorInputs {
  policy: ProjectPolicy;
  map: ProjectMap | null;
  /** The private run log, in any order; `seq` decides. */
  events: readonly RunEvent[];
  now: Iso;
  /** Verifies approval signatures (`cli/approvals.signatureCheck`). Absent: events are trusted as they are, and the page says nothing more. */
  signatureCheck?: SignatureCheck;
  /** `boundary/enforce.gatherBoundary` for the runner the project would use. Absent: the page says "not verified: no evidence was supplied". */
  boundary?: BoundaryEvidence;
  /** `store.inspectApprovalKey`'s answer, or `unreadable` with the reason. Absent: the page says the key was not checked. */
  approvalKey?: KeyTrust | { state: 'unreadable'; reason: string };
  /** `requirements/evidence.gatherRequirements` for the project. Only read when the map opts in; absent for a map that does, the page says "not checked". */
  requirements?: RequirementsEvidence;
  /** What the project says about each hidden judge suite (`cli/judgeGate.judgeSuitesFor`), so a judge pass is shown only for the approved suite. */
  judgeSuites?: Record<string, JudgeSuiteEvidence>;
  /** Whether a live process holds the project's writer lock (`openRunLogReadOnly(...).inspectWriterLock()`). Absent: not known. */
  runActive?: boolean;
  /** The data are a labelled synthetic fixture (the demo). Every page then carries the same SIMULATED DEMO DATA line the packet carries. */
  simulated?: boolean;
  sourceTimes?: SourceTimes;
  /** The map file exists but could not be read or validated: said on the page instead of pretending there is no map. */
  mapProblem?: string;
}

/** Where a claim comes from. A claim with no event says so: it is read from the project map, or it is the absence of an event. */
export interface Cite {
  seqs: number[];
  basis?: 'map' | 'absence' | 'rule';
}

export interface CheckChip { id: string; state: 'pass' | 'fail' | 'blocked' | 'stale' | 'planned' | 'unavailable' | 'not_applicable'; word: string; observedAt: Iso | null; cause: string | null; receiptId: string | null; cite: Cite }
/**
 * What the hidden-test judge said about one judge check of the slice, as the floor may show it: a verdict word, requirement ids and a fixed reason code. Never a
 * suite, a test id or name, a file, a source line or any output (the tests are hidden from the maker, and the floor is maker-visible).
 * `pass` only when the status model counts the receipt as bound to the approved suite; a receipt that is not shows as `stale`, never green.
 */
export interface JudgeView {
  checkId: string;
  verdict: 'pass' | 'fail' | 'could_not_check' | 'stale' | 'planned' | 'unavailable';
  word: string;
  /** Requirement ids only (each matches the requirement id syntax), at most 12. */
  requirements: string[];
  /** A code from the fixed judge vocabulary, or null. */
  reason: string | null;
  /** For a fail: requirement ids and a coarse category, nothing else. */
  unmet: { requirementId: string; category: string }[];
  cite: Cite;
}
/** One line of a slice's "Checked" or "Not checked" list: what it is, what happened, and the event it rests on. */
export interface ProofLine { what: string; result: string; cite: Cite }
export interface ContextPack { role: string; attempt: number | null; bytes: number; budget: number; omitted: string[]; seq: number }
export interface FindingView { id: string; severity: 'blocker' | 'major' | 'minor'; summary: string }
export interface AttemptView {
  n: number;
  head: string | null;
  captured: number | null;
  receipts: { checkId: string; state: string; receiptId: string | null; head: string | null; seq: number }[];
  checker: { verdict: string; seq: number } | null;
  repair: { seq: number; findings: number } | null;
  cite: Cite;
}

export type WaitingKind = 'none' | 'dependency' | 'plan' | 'start' | 'resume' | 'approval' | 'gate' | 'decision' | 'review' | 'reconcile' | 'boundary' | 'requirements' | 'owner';
export interface WaitingOn { kind: WaitingKind; text: string; command: string | null; cite: Cite }

export interface FloorSlice {
  id: string;
  /** Unique, HTML-safe element id for this slice. */
  domId: string;
  title: string;
  owner: string;
  dependsOn: string[];
  /** The requirement ids the map says this slice covers. Present only for a slice that declares some. */
  covers?: string[];
  risk: { size: Size | null; gates: string[]; triggers: string[] };
  state: string;
  word: string;
  tone: Tone;
  icon: IconShape;
  /** The station the slice stands at, or 'unplaced' with `unplacedReason`. */
  station: Placement;
  unplacedReason: string | null;
  stateCite: Cite;
  attempt: { n: number; max: number };
  candidate: { state: 'none' | 'current' | 'invalidated'; head: string | null; cite: Cite };
  checks: CheckChip[];
  /** The judge verdict of each hidden-test check of the slice. Present only for a slice that has a judge check. */
  judge?: JudgeView[];
  /**
   * What ran and answered on this slice's current candidate (`checked`) and what did not (`notChecked`), as in the proof packet. A failing check is under `checked`
   * and is still a failure. Project-level facts (boundary, requirements) stay in the banner.
   */
  proof: { checked: ProofLine[]; notChecked: ProofLine[] };
  checker: { state: 'none' | 'pass' | 'fail' | 'blocked' | 'stale'; word: string; counts: { blocker: number; major: number; minor: number }; findings: FindingView[]; blockedReason: string | null; cite: Cite };
  waitingOn: WaitingOn;
  packet: { path: string | null; files: string[]; exported: boolean; cite: Cite } | null;
  /** What each role was last handed in this run (`pack.built`): sizes and the ids left out, never text. Present only when the run recorded packs. */
  context?: { packs: ContextPack[]; cite: Cite };
  attempts: AttemptView[];
  /** Every event number any claim on this card cites. */
  cites: number[];
}

export interface BannerFact { text: string; cite: Cite }

export interface FloorModel {
  schema: 'arcfactory.floor/1';
  projectId: string;
  outcome: string | null;
  generatedAt: Iso;
  events: { count: number; lastSeq: number | null; lastAt: Iso | null; digest: string };
  simulated: { on: boolean; text: string };
  banner: {
    boundary: { verified: boolean; simulated: boolean; headline: string; reason: string | null; detail: string; required: string; cite: Cite };
    /** Always present. Built by the model, not read from any input, so no input can remove it. */
    gate4: string;
    alpha: string;
    plan: { state: 'approved' | 'proposal' | 'missing'; headline: string; detail: string; cite: Cite };
    key: { state: string; headline: string; detail: string; cite: Cite };
    /** `not_used` when the map does not opt in. Otherwise the state of the signed approval of the requirements ledger. */
    requirements: { state: 'not_used' | 'approved' | 'stale' | 'not_approved' | 'forged' | 'problems' | 'unreadable' | 'not_checked'; headline: string; detail: string; cite: Cite };
  };
  next: { idle: boolean; owner: string; sentence: string; command: string | null; why: string; cite: Cite };
  stations: readonly StationInfo[];
  slices: FloorSlice[];
  /** Slice ids per station, in map order. */
  lanes: Record<string, string[]>;
  unplaced: { id: string; reason: string }[];
  log: { seq: number; type: string; ts: Iso; sliceId: string | null; attempt: number | null; runId: string }[];
  warnings: string[];
}
