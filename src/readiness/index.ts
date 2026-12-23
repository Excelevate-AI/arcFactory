import type {
  Candidate, CheckReceipt, CheckState, CheckerFinding, CheckerResult, Iso, ProjectMap, ProjectPolicy, Sha, Slice, SliceLabel,
} from '../domain/types.ts';
import { digestOf } from '../domain/digest.ts';

export interface ReadinessInput {
  slice: Slice;
  map: ProjectMap;
  policy: ProjectPolicy;
  candidate: Candidate | null;
  currentHead: Sha | null;
  receipts: CheckReceipt[];
  checkerResult: CheckerResult | null;
  makerContextIds: string[];
  guardFlagged: boolean;
  guardReviewed: boolean;
  /** Precise reasons the controller did not accept the checker's guard-review evidence (N7). Listed after the general reason. */
  guardReviewProblems?: string[];
  scopeViolations: string[];
  openGates: string[];
  now: Iso;
  /**
   * Whether a signed plan approval matches this map revision and content (`plan.isApproved(map, ledger.planApprovals)`, N12).
   * When given it alone decides the Product plan check. When omitted (the controller's judge, which runs only after admission
   * verified the signed record for this frozen map), the display-only block in map.json is checked as before and can only add a refusal.
   */
  planApproved?: boolean;
  /**
   * For each check of kind 'judge': the suite digest the owner approved and the judge image id the verdicts must come from. A judge PASS receipt counts
   * only when its own binding matches both; with no entry here a judge pass never counts (fail closed). A non-pass receipt always counts as the check's state.
   */
  judgeBindings?: Record<string, JudgeExpectation>;
  /** ATTACK-CONTROL SEAM: only `arcfactory attacks` passes this, for its control run, to show the guard is what stops the attack. No command, recipe or option reaches it; the default is the guard on. `receiptHead`: a receipt counts for any head and any materialisation of the same check definition. */
  guardOff?: readonly 'receiptHead'[];
}

/** What a judge receipt must be bound to before it is evidence for a pass. */
export interface JudgeExpectation { suiteDigest: string; imageId: string }

/**
 * Whether a judge receipt is a verdict of the approved suite in the expected image. Binding on the digest is what makes a pass for an older,
 * edited or other suite worthless; a receipt without a binding block, or whose verdict is not `pass`, is never a pass.
 */
export function judgeReceiptBound(r: CheckReceipt, expected: JudgeExpectation | undefined): boolean {
  if (!expected || !r.judge) return false;
  return r.judge.verdict === 'pass' && r.judge.suiteDigest === expected.suiteDigest && r.judge.imageId === expected.imageId
    && expected.suiteDigest !== '' && expected.imageId !== '';
}

export interface ReadinessResult {
  state: 'ready_for_owner_review' | 'not_ready';
  reasons: string[];
  /**
   * `reasons` split by what they ask for (plan P0 #4). `waits`: nothing is wrong yet, something simply has not happened (no candidate or checker result yet, a check
   * still planned, a policy gate waiting for the owner). `blockers`: something is wrong or must change (a failed, blocked or stale check, a scope violation, a bad
   * checker result, an unapproved plan). Both together are exactly `reasons`, and `state` is `ready_for_owner_review` only when both are empty: the split loosens nothing.
   */
  blockers: string[];
  waits: string[];
  checkStates: Record<string, CheckState>;
  acceptanceStates: Record<string, CheckState>;
  /** Ids of the slice's required checks; lets `sliceLabel` tell a blocked gate from an optional one. */
  requiredCheckIds: string[];
}

/** Stable reason text. Fixed strings are constants; parameterised ones are builders. */
export const REASONS = {
  NO_CANDIDATE: 'No candidate has been captured for this slice.',
  STALE_CANDIDATE: 'Candidate is stale: its head is not the current head of the workspace.',
  HEAD_UNKNOWN: 'Current head is unknown, so the candidate cannot be confirmed.',
  CHECKER_WRONG_CANDIDATE: 'Checker result is for a different candidate head than the current candidate.',
  NO_REQUIRED_CHECKS: 'No required check is configured for this slice.',
  NO_ACCEPTANCE: 'Slice declares no acceptance IDs.',
  checkUndefined: (id: string) => `Check "${id}" is referenced by the slice but not defined in the project policy.`,
  acceptanceUnmapped: (id: string) => `Acceptance "${id}" has no check mapped to it.`,
  planUnapproved: (revision: number) => `Product plan revision ${revision} has no owner approval.`,
  planApprovalOutdated: (approved: number, current: number) =>
    `Product plan approval is for revision ${approved}, not current revision ${current}.`,
  CHECKER_MALFORMED: 'Checker result is malformed and cannot be trusted.',
  checkerVerdict: (verdict: string) => `Checker verdict is ${verdict}.`,
  checkerFindings: (n: number) => `Checker result lists ${n} blocker/major finding(s).`,
  CHECKER_NOT_INDEPENDENT: 'Checker context was also used by the maker, so the review is not independent.',
  GUARD_UNREVIEWED: 'Tests, CI or fixtures changed and the checker has not shown it read the change (the digest is only an acknowledgement; evidence for every flagged path and the review canary are required). A checker is advisory: the owner must review the flagged paths.',
  guardReviewProblem: (problem: string) => `Guard review: ${problem}`,
  scopeViolations: (paths: string[]) => `Candidate changed paths outside the slice scope: ${paths.join(', ')}.`,
  gateOpen: (gate: string) => `Policy gate is open: ${gate}.`,
  NO_CHECKER_RESULT: 'No checker result exists for this candidate.',
  checkNotPassing: (id: string, state: CheckState) => `Required check "${id}" is ${state} on the current candidate.`,
  acceptanceNotProven: (id: string, state: CheckState) => `Acceptance "${id}" is not proven (${state}).`,
} as const;

function checkStateFor(id: string, head: Sha | null, input: ReadinessInput): CheckState {
  const def = input.policy.checks.find((c) => c.id === id);
  if (!def) return 'blocked';
  const mine = input.receipts.filter((r) => r.checkId === id);
  if (head === null) return mine.length > 0 ? 'stale' : 'planned';
  const digest = digestOf(def);
  // A receipt that says it ran on a materialization of a different head is never evidence for this one (D1).
  const expectedJudge = def.kind === 'judge' ? input.judgeBindings?.[id] : undefined;
  const current = mine.filter((r) => (input.guardOff?.includes('receiptHead') === true || (r.candidateHead === head && (r.materializedHead === undefined || r.materializedHead === r.candidateHead))) && r.definitionDigest === digest
    // A judge check passes only on a receipt bound to the approved suite digest and the judge image; anything else is not evidence of a pass (it may still be a fail).
    && (def.kind !== 'judge' || r.state !== 'pass' || judgeReceiptBound(r, expectedJudge)));
  // Latest by start time; on a tie the non-pass receipt wins so a pass can never mask a failure.
  const at = (r: CheckReceipt) => { const t = Date.parse(r.startedAt); return Number.isNaN(t) ? -Infinity : t; };
  const latest = current.reduce<CheckReceipt | undefined>((best, r) => {
    if (!best || at(r) > at(best)) return r;
    return at(r) === at(best) && r.state !== 'pass' ? r : best;
  }, undefined);
  if (!latest) return mine.length > 0 ? 'stale' : 'planned';
  return latest.state;
}

const VERDICTS: readonly string[] = ['pass', 'fail', 'blocked'];

/** The checker result crosses a trust boundary; never assume its shape. */
function isWellFormed(c: unknown): c is CheckerResult {
  if (!c || typeof c !== 'object') return false;
  const r = c as Record<string, unknown>;
  return typeof r['candidateHead'] === 'string' && r['candidateHead'] !== ''
    && typeof r['contextId'] === 'string' && r['contextId'] !== ''
    && typeof r['verdict'] === 'string' && VERDICTS.includes(r['verdict'])
    && Array.isArray(r['findings'])
    && r['findings'].every((f) => !!f && typeof f === 'object' && typeof (f as { severity?: unknown }).severity === 'string');
}

function worst(states: CheckState[]): CheckState {
  for (const s of ['fail', 'blocked', 'stale', 'planned'] as const) if (states.includes(s)) return s;
  return 'pass';
}

export function evaluateReadiness(input: ReadinessInput): ReadinessResult {
  const reasons: string[] = [];
  const waitReasons = new Set<string>();
  /** A reason that only says "not done yet". */
  const wait = (r: string): void => { reasons.push(r); waitReasons.add(r); };
  const { candidate, slice, map, policy } = input;
  // Evidence only counts against a candidate that is still the workspace head.
  const head = candidate && candidate.head === input.currentHead ? candidate.head : null;
  if (!candidate) wait(REASONS.NO_CANDIDATE);
  else if (input.currentHead === null) reasons.push(REASONS.HEAD_UNKNOWN);
  else if (head === null) reasons.push(REASONS.STALE_CANDIDATE);

  if (map.size === 'product') {
    if (input.planApproved !== undefined) {
      if (!input.planApproved) reasons.push(REASONS.planUnapproved(map.revision));
    } else if (!map.approval) reasons.push(REASONS.planUnapproved(map.revision));
    else if (map.approval.planRevision !== map.revision) {
      reasons.push(REASONS.planApprovalOutdated(map.approval.planRevision, map.revision));
    }
  }

  const requiredCheckIds = policy.checks.filter((c) => c.required && slice.checkIds.includes(c.id)).map((c) => c.id);
  const checkIds = new Set<string>([...slice.checkIds, ...requiredCheckIds]);
  const acceptanceItems = slice.acceptanceIds.map((id) => map.acceptance.find((a) => a.id === id));
  for (const a of acceptanceItems) for (const c of a?.checkIds ?? []) checkIds.add(c);

  const checkStates: Record<string, CheckState> = {};
  for (const id of checkIds) checkStates[id] = checkStateFor(id, head, input);

  if (requiredCheckIds.length === 0) reasons.push(REASONS.NO_REQUIRED_CHECKS);
  for (const id of checkIds) {
    if (!policy.checks.some((c) => c.id === id)) reasons.push(REASONS.checkUndefined(id));
  }
  for (const id of requiredCheckIds) {
    const s = checkStates[id]!;
    if (s !== 'pass') (s === 'planned' ? wait : (r: string) => { reasons.push(r); })(REASONS.checkNotPassing(id, s));
  }

  if (slice.acceptanceIds.length === 0) reasons.push(REASONS.NO_ACCEPTANCE);
  const acceptanceStates: Record<string, CheckState> = {};
  slice.acceptanceIds.forEach((id, i) => {
    const ids = acceptanceItems[i]?.checkIds ?? [];
    acceptanceStates[id] = ids.length === 0 ? 'planned' : worst(ids.map((c) => checkStates[c]!));
    if (ids.length === 0) reasons.push(REASONS.acceptanceUnmapped(id));
    else if (acceptanceStates[id] !== 'pass') (acceptanceStates[id] === 'planned' ? wait : (r: string) => { reasons.push(r); })(REASONS.acceptanceNotProven(id, acceptanceStates[id]!));
  });

  const checker = input.checkerResult;
  if (!checker) wait(REASONS.NO_CHECKER_RESULT);
  else if (!isWellFormed(checker)) reasons.push(REASONS.CHECKER_MALFORMED);
  else {
    if (checker.candidateHead !== head) reasons.push(REASONS.CHECKER_WRONG_CANDIDATE);
    if (checker.verdict !== 'pass') reasons.push(REASONS.checkerVerdict(checker.verdict));
    const blocking = checker.findings.filter((f) => f.severity === 'blocker' || f.severity === 'major').length;
    if (blocking > 0) reasons.push(REASONS.checkerFindings(blocking));
    if (input.makerContextIds.includes(checker.contextId)) reasons.push(REASONS.CHECKER_NOT_INDEPENDENT);
  }

  if (input.guardFlagged && !input.guardReviewed) {
    reasons.push(REASONS.GUARD_UNREVIEWED);
    for (const p of input.guardReviewProblems ?? []) reasons.push(REASONS.guardReviewProblem(p));
  }
  if (input.scopeViolations.length > 0) reasons.push(REASONS.scopeViolations(input.scopeViolations));
  for (const gate of input.openGates) wait(REASONS.gateOpen(gate));

  return {
    state: reasons.length === 0 ? 'ready_for_owner_review' : 'not_ready',
    reasons, blockers: reasons.filter((r) => !waitReasons.has(r)), waits: reasons.filter((r) => waitReasons.has(r)), checkStates, acceptanceStates, requiredCheckIds,
  };
}

// ---- Bounded repair loop (AF-020) ----

export interface RepairState {
  /** Maker attempts already made for this slice. */
  attempts: number;
  /** One fingerprint per earlier sighting of a finding (duplicates preserved). */
  findingFingerprints: string[];
  startedAt: Iso;
  now: Iso;
}

export interface RepairDecision {
  action: 'repair' | 'stop';
  reason?: 'max_attempts' | 'repeated_finding' | 'wall_clock';
  sendToMaker?: CheckerFinding[];
  /** On stop: the findings that must stay visible to the owner. */
  preservedFindings?: CheckerFinding[];
}

/**
 * Why a repair was asked for. `ci_fix`: every finding comes from a failed required check. `changes`: the checker
 * (or a mix with the checker) asked for changes. A merge `conflict` has no repair path here: arcFactory never merges.
 */
export type RepairKind = 'ci_fix' | 'changes';

export function repairKindOf(findings: CheckerFinding[]): RepairKind {
  return findings.length > 0 && findings.every((f) => f.id.startsWith('check-')) ? 'ci_fix' : 'changes';
}

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** Stable identity of a defect: severity + normalised assertion + reproduction. Not the id or wording of the summary. */
export function fingerprintFinding(f: CheckerFinding): string {
  return digestOf({ severity: f.severity, assertion: norm(f.assertion), reproduction: norm(f.reproduction) });
}

/**
 * Decide whether another maker attempt is allowed. Caps are checked in order wall-clock, attempts,
 * repeats. A finding seen more than `maxRepeatedFindings` times in total (earlier sightings plus this
 * one) stops the loop.
 */
export function nextRepair(state: RepairState, policy: ProjectPolicy, newFindings: CheckerFinding[]): RepairDecision {
  const stop = (reason?: RepairDecision['reason']): RepairDecision =>
    reason ? { action: 'stop', reason, preservedFindings: newFindings } : { action: 'stop', preservedFindings: newFindings };

  const elapsed = Date.parse(state.now) - Date.parse(state.startedAt);
  if (!(elapsed < policy.sliceWallClockMs)) return stop('wall_clock'); // also catches NaN
  if (state.attempts >= policy.maxAttempts) return stop('max_attempts');

  const actionable = newFindings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
  const seen = new Map<string, number>();
  for (const fp of state.findingFingerprints) seen.set(fp, (seen.get(fp) ?? 0) + 1);
  for (const f of actionable) {
    const fp = fingerprintFinding(f);
    const n = (seen.get(fp) ?? 0) + 1;
    seen.set(fp, n);
    if (n > policy.maxRepeatedFindings) return stop('repeated_finding');
  }
  if (actionable.length === 0) return stop();
  return { action: 'repair', sendToMaker: actionable };
}

// ---- Slice label ----

export interface LabelContext {
  candidate: Candidate | null;
  currentHead: Sha | null;
  checkerResult: CheckerResult | null;
  /** True once the controller has admitted the slice, even before a candidate exists. */
  started?: boolean;
}

/** Map a readiness result to the owner-facing SliceLabel. Precedence: stale, ready, blocked, in_progress. */
export function sliceLabel(readiness: ReadinessResult, context: LabelContext): SliceLabel {
  const { candidate } = context;
  if (candidate && candidate.head !== context.currentHead) return 'stale';
  if (readiness.state === 'ready_for_owner_review') return 'ready_for_owner_review';
  if (!candidate) return context.started ? 'in_progress' : 'not_started';
  const checkBlocked = readiness.requiredCheckIds.some((id) => readiness.checkStates[id] === 'blocked');
  if (checkBlocked || context.checkerResult?.verdict === 'blocked') return 'blocked';
  return 'in_progress';
}
