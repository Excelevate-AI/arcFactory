import { redactInto } from './redact.ts';
import type { RedactTally } from './redact.ts';
import type {
  AcceptanceRow, BoundaryRow, BuildPacketInput, CheckerRow, EvidenceState, JudgeRow, PacketJson, ReceiptRow, RequirementsRow, SourceRef, SourceRow, SourceState,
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
    const why = c.state === 'fail' ? `a hidden test failed${c.unmet.length > 0 ? ` (${c.unmet.map((u) => `${u.requirementId}: ${u.failureCategory}`).join(', ')})` : ''}`
      : c.state === 'could_not_check' ? `could not check (${c.reasonCode ?? 'no reason recorded'})`
        : c.state === 'STALE' ? 'the receipt is stale or not bound to the approved suite and image' : 'it has not run on this candidate';
    return `${c.requirements.length > 0 ? c.requirements.join(', ') : `check ${c.checkId}`}: not judged (hidden suite ${c.suiteId}, check ${c.checkId}): ${why}`;
  });
  return {
    line: `Judge: ${checks.length} hidden-test check${checks.length === 1 ? '' : 's'}; ${judgedRequirements.length > 0 ? `judged by approved hidden tests: ${judgedRequirements.join(', ')}` : 'no requirement is judged on this candidate'}. ${JUDGE_LIMIT_LINE}`,
    checks, judgedRequirements, notChecked,
  };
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
    boundary: boundaryRow(input, eventRef('boundary.receipt')),
    ...(input.map.requirements ? { requirements: requirementsRow(input, eventRef('requirements.approved')) } : {}),
    ...(input.judge && input.judge.checks.length > 0 ? { judge: judgeRow(input.judge) } : {}),
    knownGaps: [...input.knownGaps],
    pendingApprovals: input.pendingApprovals.map((a) => ({ action: a.action, target: a.target })),
    reproduction: [...input.reproduction],
    sources: states.map(({ s, state }): SourceRow => ({
      kind: s.kind, ref: s.ref, digest: s.digest ?? null, checkedAt: s.checkedAt, state,
    })),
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
