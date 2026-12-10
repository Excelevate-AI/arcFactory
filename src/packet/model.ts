import { redactInto } from './redact.ts';
import type { RedactTally } from './redact.ts';
import type {
  AcceptanceRow, BoundaryRow, BuildPacketInput, CheckedRow, CheckerRow, EvidenceState, JudgeRow, NotCheckedRow, PacketJson, ReceiptRow, RequirementsRow, SourceRef, SourceRow, SourceState,
} from './types.ts';

export const READY_LINE = 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)';
export const NOT_READY_LINE = 'NOT READY';

/** Items that never enter a packet. Optional items are appended when policy.includeInPacket does not name them. */
const ALWAYS_EXCLUDED = ['raw prompts', 'private tool traces', 'credentials', 'run-log events', 'client-only content'];
const OPTIONAL_ITEMS = ['trust-boundaries', 'allowed-data', 'receipt-cwd'] as const;

export interface Model { json: PacketJson; redactions: RedactTally }

const short = (sha: string) => sha.slice(0, 7);
const same = (a: SourceRef, b: SourceRef) => a.kind === b.kind && a.ref === b.ref;
const fileId = (ref: string) => (ref.split(/[\\/]/).pop() ?? ref).replace(/\.[A-Za-z0-9]+$/, '');
const label = (s: SourceRef) => `${s.kind}:${s.ref}`;

function sourceState(s: SourceRef, input: BuildPacketInput): SourceState {
  const c = input.sourceCheck;
  if (!c) return 'unverified';
  if (c.unavailable.some((x) => same(x, s))) return 'UNAVAILABLE';
  if (c.stale.some((x) => same(x, s))) return 'STALE';
  return c.ok.some((x) => same(x, s)) ? 'ok' : 'unverified';
}

function worst(states: SourceState[]): SourceState {
  for (const bad of ['UNAVAILABLE', 'STALE'] as const) if (states.includes(bad)) return bad;
  return states.includes('unverified') ? 'unverified' : 'ok';
}

export const BOUNDARY_NOT_VERIFIED_LINE = "Boundary: NOT VERIFIED. The maker ran with the owner's user permissions; arcFactory did not measure containment (ADR-004).";

/** The boundary row. No input is NOT VERIFIED, so a packet can never read an unverified boundary as an absent line. */
function boundaryRow(input: BuildPacketInput, sourceOf: (kind: SourceRef['kind']) => string): BoundaryRow {
  const b = input.boundary;
  if (b === undefined || !b.verified) {
    return {
      verified: false, line: BOUNDARY_NOT_VERIFIED_LINE, reason: b === undefined ? 'not_supplied' : b.reason, receiptId: null, runnerDigest: null, checkedAt: null,
      validUntil: null, simulated: false, source: 'no current passing boundary.receipt',
    };
  }
  return {
    verified: true,
    line: `Boundary: verified for runner configuration ${b.runnerDigest.slice(0, 12)}: receipt ${b.receiptId}, checked ${b.checkedAt}, valid until ${b.validUntil}. A measurement of that one configuration, not a guarantee of containment (ADR-004).${b.simulated ? ' The measured runner was a SIMULATED test double.' : ''}`,
    reason: null, receiptId: b.receiptId, runnerDigest: b.runnerDigest.slice(0, 12), checkedAt: b.checkedAt, validUntil: b.validUntil, simulated: b.simulated,
    source: sourceOf('event'),
  };
}

export const REQUIREMENTS_NOT_APPROVED_LINE = 'Requirements: NOT APPROVED. No signed owner approval of the requirements ledger is recorded for this packet.';
export const REQUIREMENTS_LIMIT_LINE = 'The approval covers the requirement text and which slices declare them. It does not prove that the checks test the requirement.';

/** The requirements row, for a map that opts in. The ids come from the slice; the text only from an approved ledger. */
function requirementsRow(input: BuildPacketInput, sourceOf: (kind: SourceRef['kind']) => string): RequirementsRow {
  const declared = [...(input.slice.covers ?? [])];
  const r = input.requirements;
  if (r === undefined || !r.approved) {
    return {
      state: 'not_approved', line: REQUIREMENTS_NOT_APPROVED_LINE, declared, covered: [], path: input.map.requirements?.file ?? null, digest: null,
      approver: null, approvalId: null, approvedAt: null, source: 'no current requirements.approved event',
    };
  }
  const covered = declared.flatMap((id) => {
    const found = r.requirements.find((x) => x.id === id);
    return found ? [{ id: found.id, kind: found.kind, text: found.text }] : [];
  });
  return {
    state: 'approved',
    line: `Requirements: approved by ${r.approver} for ledger ${r.digest.slice(0, 12)}; this slice declares ${declared.length} of ${r.requirements.length}. ${REQUIREMENTS_LIMIT_LINE}`,
    declared, covered, path: r.path, digest: r.digest.slice(0, 12), approver: r.approver, approvalId: r.approvalId, approvedAt: r.at,
    source: sourceOf('event'),
  };
}

export const JUDGE_LIMIT_LINE = 'A judge pass means the owner-approved hidden tests passed on this exact head in an offline room. It is not proof beyond what those tests exercise, and the tests are not shown here.';

function judgeWhy(c: JudgeRow['checks'][number]): string {
  return c.state === 'fail' ? `a hidden test failed${c.unmet.length > 0 ? ` (${c.unmet.map((u) => `${u.requirementId}: ${u.failureCategory}`).join(', ')})` : ''}`
    : c.state === 'could_not_check' ? `could not check (${c.reasonCode ?? 'no reason recorded'})`
      : c.state === 'STALE' ? 'the receipt is stale or not bound to the approved suite and image' : 'it has not run on this candidate';
}

/** The judge row: requirement ids, states and coarse categories only. A check that did not pass is listed under "not checked", never counted as covered. */
function judgeRow(j: NonNullable<BuildPacketInput['judge']>): JudgeRow {
  const checks: JudgeRow['checks'] = j.checks.map((c) => ({
    checkId: c.checkId, suiteId: c.suiteId, state: c.state, requirements: [...c.requirements],
    suiteDigest: c.suiteDigest ? c.suiteDigest.slice(0, 12) : null,
    imageId: c.imageId ? c.imageId.replace(/^sha256:/, '').slice(0, 12) : null,
    reasonCode: c.reasonCode, unmet: c.unmet.map((u) => ({ ...u })),
  }));
  const judgedRequirements = [...new Set(checks.filter((c) => c.state === 'pass').flatMap((c) => c.requirements))].sort();
  const notChecked = checks.filter((c) => c.state !== 'pass').map((c) => {
    const why = judgeWhy(c);
    return `${c.requirements.length > 0 ? c.requirements.join(', ') : `check ${c.checkId}`}: not judged (hidden suite ${c.suiteId}, check ${c.checkId}): ${why}`;
  });
  return {
    line: `Judge: ${checks.length} hidden-test check${checks.length === 1 ? '' : 's'}; ${judgedRequirements.length > 0 ? `judged by approved hidden tests: ${judgedRequirements.join(', ')}` : 'no requirement is judged on this candidate'}. ${JUDGE_LIMIT_LINE}`,
    checks, judgedRequirements, notChecked,
  };
}


export const CHECKED_NONE_LINE = 'Nothing ran on this candidate, so nothing is listed as checked.';
export const NOT_CHECKED_NONE_LINE = 'No unchecked item is recorded. This list holds only what this packet\'s sources record; it is not a claim that nothing else is unchecked.';

/**
 * The top-level pair. "Checked" is only what ran on this exact head and gave an answer (a pass or a fail); "Not checked" is everything that did not run or ended
 * could_not_check, blocked, stale or unavailable. One item lands in exactly one of the two: a blocked or stale receipt is never counted as checked, a judge
 * could_not_check is never counted as checked, and a check that did not run at all is named, not left out.
 */
function checkedLists(input: BuildPacketInput, p: {
  head: string; receipts: ReceiptRow[]; checker: CheckerRow | null; acceptance: AcceptanceRow[]; boundary: BoundaryRow; requirements: RequirementsRow | undefined;
  judge: JudgeRow | undefined; sources: SourceRow[];
}): { checked: CheckedRow[]; notChecked: NotCheckedRow[] } {
  const checked: CheckedRow[] = [];
  const notChecked: NotCheckedRow[] = [];
  const named = new Set<string>();
  const judgeIds = new Set((p.judge?.checks ?? []).map((c) => c.checkId));

  // Ordinary checks: the latest receipt on this head decides. Judge checks are decided by the judge row below (a judge pass counts only when bound to the approved suite).
  const byCheck = new Map<string, ReceiptRow[]>();
  for (const r of p.receipts) if (!judgeIds.has(r.checkId)) byCheck.set(r.checkId, [...(byCheck.get(r.checkId) ?? []), r]);
  for (const [checkId, rows] of byCheck) {
    const sorted = [...rows].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const current = sorted.filter((r) => r.candidateHead === p.head);
    const latest = current.at(-1);
    const what = `check ${checkId}`;
    named.add(what);
    if (latest === undefined) {
      notChecked.push({ kind: 'check', what, state: 'stale', why: `the only receipt is for another head than ${short(p.head)}` });
    } else if (latest.state === 'pass' || latest.state === 'fail') {
      checked.push({ kind: 'check', what, result: `${latest.state}${latest.exitCode === null ? '' : ` (exit ${latest.exitCode})`}`, source: latest.source });
    } else {
      const state = latest.state === 'blocked' ? 'blocked' : latest.state === 'STALE' ? 'stale' : latest.state === 'UNAVAILABLE' ? 'unavailable' : 'not_run';
      notChecked.push({ kind: 'check', what, state, why: `receipt ${latest.id} is ${latest.state}${latest.cause ? ` (${latest.cause})` : ''}; it gave no answer` });
    }
  }
  for (const u of input.unrunChecks ?? []) {
    const what = `check ${u.checkId}`;
    if (named.has(what) || judgeIds.has(u.checkId)) continue;
    named.add(what);
    notChecked.push({ kind: 'check', what, state: 'not_run', why: u.why });
  }

  for (const c of p.judge?.checks ?? []) {
    const what = `hidden-test check ${c.checkId} (suite ${c.suiteId})${c.requirements.length > 0 ? `, requirements ${c.requirements.join(', ')}` : ''}`;
    if (c.state === 'pass' || c.state === 'fail') {
      checked.push({ kind: 'judge', what, result: c.state === 'pass' ? 'pass' : `fail${c.unmet.length > 0 ? ` (${c.unmet.map((u) => `${u.requirementId}: ${u.failureCategory}`).join(', ')})` : ''}`, source: 'judge receipt' });
    } else {
      notChecked.push({ kind: 'judge', what, state: c.state === 'could_not_check' ? 'could_not_check' : c.state === 'STALE' ? 'stale' : 'not_run', why: judgeWhy(c) });
    }
  }

  if (p.checker === null) {
    notChecked.push({ kind: 'checker', what: 'independent checker', state: 'not_run', why: 'no checker result is recorded for this candidate' });
  } else if (p.checker.verdict === 'pass' || p.checker.verdict === 'fail') {
    checked.push({ kind: 'checker', what: `independent checker (context ${p.checker.contextId})`, result: `${p.checker.verdict}; ${p.checker.findings.length} finding${p.checker.findings.length === 1 ? '' : 's'}`, source: p.checker.source });
  } else {
    const state = p.checker.verdict === 'blocked' ? 'blocked' : p.checker.verdict === 'STALE' ? 'stale' : 'unavailable';
    notChecked.push({ kind: 'checker', what: `independent checker (context ${p.checker.contextId})`, state, why: p.checker.blockedReason ?? `the checker result is ${p.checker.verdict}` });
  }

  if (p.boundary.verified) {
    checked.push({ kind: 'boundary', what: `runner boundary for configuration ${p.boundary.runnerDigest ?? '?'}`, result: `verified${p.boundary.simulated ? ' (simulated test double)' : ''}; one configuration, not a guarantee`, source: p.boundary.source });
  } else {
    notChecked.push({ kind: 'boundary', what: 'runner boundary', state: 'unverified', why: `containment was not measured (${p.boundary.reason ?? 'no reason recorded'})` });
  }

  if (p.requirements) {
    if (p.requirements.state === 'approved') {
      checked.push({ kind: 'requirements', what: `owner approval of requirements ledger ${p.requirements.digest ?? '?'}`, result: `approved by ${p.requirements.approver ?? '?'}; it does not prove the checks test the requirements`, source: p.requirements.source });
    } else {
      notChecked.push({ kind: 'requirements', what: 'owner approval of the requirements ledger', state: 'not_approved', why: 'no signed approval is recorded' });
    }
  }

  const okSources = p.sources.filter((s) => s.state === 'ok');
  if (okSources.length > 0) checked.push({ kind: 'sources', what: `${okSources.length} of ${p.sources.length} recorded sources re-read`, result: 'current', source: 'source check' });
  for (const state of ['STALE', 'UNAVAILABLE', 'unverified'] as const) {
    const rows = p.sources.filter((s) => s.state === state);
    if (rows.length > 0) {
      notChecked.push({
        kind: 'sources', what: `${rows.length} recorded source${rows.length === 1 ? '' : 's'}: ${rows.map((r) => `${r.kind}:${r.ref}`).join(', ')}`,
        state: state === 'STALE' ? 'stale' : state === 'UNAVAILABLE' ? 'unavailable' : 'unverified',
        why: state === 'unverified' ? 'they were not re-read' : `they were re-read and found ${state}`,
      });
    }
  }

  for (const a of p.acceptance) {
    if (a.state !== 'planned') continue;
    notChecked.push(a.checkId === null
      ? { kind: 'acceptance', what: `acceptance ${a.id}`, state: 'not_mapped', why: 'no check is mapped to it' }
      : { kind: 'acceptance', what: `acceptance ${a.id} (check ${a.checkId})`, state: 'not_run', why: `check ${a.checkId} has no receipt on this candidate` });
  }
  return { checked, notChecked };
}

/** Build the single validated model both renderings come from. Every string is redacted once, here. */
export function buildModel(input: BuildPacketInput): Model {
  const { map, slice, candidate, policy } = input;
  if (map.projectId !== policy.projectId) {
    throw new Error(`buildPacket: map project ${map.projectId} does not match policy project ${policy.projectId}`);
  }
  if (candidate.sliceId !== slice.id || !map.slices.some((s) => s.id === slice.id)) {
    throw new Error(`buildPacket: candidate slice ${candidate.sliceId} does not match slice ${slice.id} of the map`);
  }
  const head = candidate.head;
  const reasons = [...input.readiness.reasons];
  const states = input.sources.map((s) => ({ s, state: sourceState(s, input) }));
  const stateOfKind = (kind: SourceRef['kind']) => worst(states.filter((x) => x.s.kind === kind).map((x) => x.state));
  const refsOfKind = (kind: SourceRef['kind']) => input.sources.filter((s) => s.kind === kind).map(label).join(', ') || 'none recorded';
  // Event sources are cited by the kind of event, so the boundary receipt and the requirements approval each name their own.
  const eventRef = (prefix: string) => () => input.sources.filter((s) => s.kind === 'event' && s.ref.startsWith(`${prefix} `)).map(label).join(', ') || 'none recorded';
  for (const { s, state } of states) {
    if (state === 'UNAVAILABLE' || state === 'STALE') reasons.push(`source ${label(s)} is ${state}`);
  }

  const receipts: ReceiptRow[] = input.receipts.map((r) => {
    const match = states.find((x) => x.s.kind === 'receipt' && (x.s.ref === r.id || fileId(x.s.ref) === r.id));
    let state: EvidenceState = r.state;
    if (r.candidateHead !== head) {
      state = 'STALE';
      reasons.push(`receipt ${r.id} is for head ${short(r.candidateHead)}, not candidate head ${short(head)}`);
    } else if (match?.state === 'UNAVAILABLE' || match?.state === 'STALE') {
      state = match.state;
    }
    const env: ReceiptRow['environment'] = { platform: r.environment.platform, node: r.environment.node };
    if (policy.includeInPacket.includes('receipt-cwd')) env.cwd = r.environment.cwd;
    return {
      id: r.id, checkId: r.checkId, state, cause: r.cause ?? null, exitCode: r.exitCode, durationMs: r.durationMs,
      startedAt: r.startedAt, candidateHead: r.candidateHead, outputDigest: r.outputDigest,
      outputExcerpt: r.outputExcerpt, environment: env, source: match ? label(match.s) : 'none recorded',
    };
  });

  let checker: CheckerRow | null = null;
  if (input.checkerResult) {
    const c = input.checkerResult;
    const cs = stateOfKind('checker');
    let verdict: CheckerRow['verdict'] = c.verdict;
    if (c.candidateHead !== head) {
      verdict = 'STALE';
      reasons.push(`checker result is for head ${short(c.candidateHead)}, not candidate head ${short(head)}`);
    } else if (cs === 'UNAVAILABLE' || cs === 'STALE') verdict = cs;
    checker = {
      contextId: c.contextId, candidateHead: c.candidateHead, verdict, blockedReason: c.blockedReason ?? null,
      findings: c.findings.map((f) => ({
        id: f.id, severity: f.severity, acceptanceId: f.acceptanceId ?? null, summary: f.summary,
        assertion: f.assertion, reproduction: f.reproduction,
      })),
      source: refsOfKind('checker'),
    };
  }

  const acceptance: AcceptanceRow[] = [];
  for (const id of slice.acceptanceIds) {
    const item = map.acceptance.find((a) => a.id === id);
    if (!item) continue;
    const findingIds = (checker?.findings ?? []).filter((f) => f.acceptanceId === id).map((f) => f.id);
    const checkIds: (string | null)[] = item.checkIds.length ? item.checkIds : [null];
    for (const checkId of checkIds) {
      const mine = receipts.filter((r) => r.checkId === checkId);
      const current = mine.filter((r) => r.candidateHead === head).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).pop();
      const chosen = current ?? mine.sort((a, b) => a.startedAt.localeCompare(b.startedAt)).pop();
      acceptance.push({
        id, text: item.text, checkId, findingIds,
        state: chosen ? chosen.state : 'planned',
        source: chosen ? chosen.source : 'none recorded',
      });
    }
  }

  const degraded = reasons.length > input.readiness.reasons.length;
  const ready = input.readiness.state === 'ready_for_owner_review' && !degraded;
  const observed = input.receipts.map((r) => r.startedAt).sort();
  const checked = input.sources.map((s) => s.checkedAt).sort();
  const planState = stateOfKind('map');
  const candState = stateOfKind('git');
  const optional: Pick<PacketJson, 'trustBoundaries' | 'allowedData'> = {};
  if (policy.includeInPacket.includes('trust-boundaries')) optional.trustBoundaries = [...map.trustBoundaries];
  if (policy.includeInPacket.includes('allowed-data')) optional.allowedData = [...slice.allowedData];

  const sourceRows = states.map(({ s, state }): SourceRow => ({ kind: s.kind, ref: s.ref, digest: s.digest ?? null, checkedAt: s.checkedAt, state }));
  const boundary = boundaryRow(input, eventRef('boundary.receipt'));
  const requirements = input.map.requirements ? requirementsRow(input, eventRef('requirements.approved')) : undefined;
  const judge = input.judge && input.judge.checks.length > 0 ? judgeRow(input.judge) : undefined;
  const lists = checkedLists(input, { head, receipts, checker, acceptance, boundary, requirements, judge, sources: sourceRows });

  const raw: PacketJson = {
    schema: 'arcfactory.proof-packet/1',
    status: ready ? 'ready_for_owner_review' : 'not_ready',
    statusLine: ready ? READY_LINE : NOT_READY_LINE,
    reasons,
    simulated: input.simulated === true,
    projectId: map.projectId,
    planRevision: map.revision,
    outcome: map.outcome,
    slice: { id: slice.id, title: slice.title, goal: slice.goal },
    candidate: {
      attempt: candidate.attempt, base: candidate.base, head,
      changedPaths: [...candidate.changedPaths], capturedAt: candidate.capturedAt,
    },
    claims: { plan: planState, planSource: refsOfKind('map'), candidate: candState, candidateSource: refsOfKind('git') },
    generatedAt: input.generatedAt,
    checksObservedAt: observed.length ? observed[observed.length - 1]! : null,
    sourcesCheckedAt: checked.length ? checked[checked.length - 1]! : null,
    acceptance, receipts, checker,
    ...lists,
    boundary,
    ...(requirements ? { requirements } : {}),
    ...(judge ? { judge } : {}),
    knownGaps: [...input.knownGaps],
    pendingApprovals: input.pendingApprovals.map((a) => ({ action: a.action, target: a.target })),
    reproduction: [...input.reproduction],
    sources: sourceRows,
    ...optional,
    excluded: [
      ...ALWAYS_EXCLUDED,
      ...OPTIONAL_ITEMS.filter((i) => !policy.includeInPacket.includes(i)),
    ],
    redactions: [],
  };
  const tally: RedactTally = new Map();
  const json = redactDeep(raw, tally, input.redaction ?? {}) as PacketJson;
  json.redactions = [...tally.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) => ({ kind, count }));
  return { json, redactions: tally };
}

function redactDeep(v: unknown, tally: RedactTally, opts: { emails?: boolean }): unknown {
  if (typeof v === 'string') return redactInto(v, tally, opts);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, tally, opts));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = redactDeep(x, tally, opts);
    return out;
  }
  return v;
}
