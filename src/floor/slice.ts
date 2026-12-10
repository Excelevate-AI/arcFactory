// One slice's card, derived from the run log and the status model's own per-slice view. The floor adds no second judgement of checks,
// readiness or approvals: it asks `projectStatus` about the slice (with only that slice's events) and arranges the answer by station.
import type { ProjectMap, ProjectPolicy, RunEvent, Slice } from '../domain/types.ts';
import { sanitize } from '../packet/index.ts';
import { classifyRisk } from '../policy/index.ts';
import { projectStatus, COMMANDS } from '../status/model.ts';
import type { StatusModel } from '../status/index.ts';
import { BOUNDARY_REPAIR } from '../boundary/enforce.ts';
import { placeState, STATES, isFloorState } from './stations.ts';
import type { FloorState, StationId } from './stations.ts';
import { JUDGE_REASON_CODES } from '../judge/provider.ts';
import { REQUIREMENT_ID } from '../requirements/schema.ts';
import { proofOf } from './proof.ts';
import type { AttemptView, CheckChip, Cite, ContextPack, FindingView, FloorInputs, FloorSlice, JudgeView, WaitingOn } from './types.ts';

type Data = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
export const clean = (s: string): string => sanitize(s).trim();
export const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const text = (v: unknown, n = 240): string => cap(clean(typeof v === 'string' ? v : ''), n);
const head7 = (h: string | null): string | null => (h ? h.slice(0, 7) : null);
/** A claim with no event says why: it comes from the map, or it is the absence of an event. */
const cite = (seqs: Iterable<number | undefined>, basis?: Cite['basis']): Cite => {
  const list = [...new Set([...seqs].filter((n): n is number => typeof n === 'number'))].sort((a, b) => a - b);
  return { seqs: list, ...(basis ? { basis } : list.length === 0 ? { basis: 'absence' as const } : {}) };
};

const KNOWN_LABELS = ['not_started', 'in_progress', 'blocked', 'ready_for_owner_review', 'stale'];
const HUMAN_ONLY = ['merge', 'deploy', 'production_exposure'];
const PLAN_APPROVE = 'arcfactory plan approve --as <Name>';
const REQUIREMENTS_APPROVE = 'arcfactory requirements approve --as <Name>';
/** What repairs a requirements refusal now: approving when only the approval is missing, the check when the file or coverage is wrong, resuming once it is approved. */
const requirementsFix = (state: string): string => (state === 'not_approved' || state === 'stale' || state === 'forged' ? REQUIREMENTS_APPROVE : state === 'approved' ? COMMANDS.resume : 'arcfactory requirements check');
const CHECK_WORD: Record<CheckChip['state'], string> = { pass: 'pass', fail: 'fail', blocked: 'blocked', stale: 'stale', planned: 'planned', unavailable: 'unavailable', not_applicable: 'not applicable' };

export interface SliceContext {
  inputs: FloorInputs;
  events: readonly RunEvent[];
  map: ProjectMap | null;
  policy: ProjectPolicy;
  planApproved: boolean;
  /** Whether the map opts in to the requirements ledger, and whether it is approved right now (`state` is the status model's word for it). */
  requirements: { used: boolean; approved: boolean; state: string };
}

function lastOf<T extends RunEvent>(list: readonly T[], pred: (e: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (pred(list[i]!)) return list[i];
  return undefined;
}

const seqOfSource = (source: string): number | undefined => {
  const m = /^event (\d+)$/.exec(source);
  return m ? Number(m[1]) : undefined;
};

/** `covers` only for a slice that declares some, so a project without the ledger has cards exactly as before. */
const coversOf = (slice: Slice | null): { covers?: string[] } => (slice?.covers && slice.covers.length > 0 ? { covers: slice.covers.map(clean) } : {});

function riskOf(map: ProjectMap, slice: Slice): FloorSlice['risk'] {
  const r = classifyRisk({ text: [slice.title, slice.goal].join('\n'), changedPaths: slice.allowedPaths, requestedSize: map.size, job: map.job });
  return { size: r.size, gates: r.requiredGates.map(clean), triggers: r.triggers.map(clean) };
}

/**
 * Sequence numbers of `approval.waiting` events asking to export a packet that was exported afterwards for the same slice. The export is
 * what the approval was waiting for, so the page does not offer it again as a thing that needs a person.
 */
export function mootExportWaits(events: readonly RunEvent[]): Set<number> {
  const exportedAt = new Map<string, number>();
  for (const e of events) if (e.type === 'packet.exported' && e.sliceId !== undefined) exportedAt.set(e.sliceId, Math.max(exportedAt.get(e.sliceId) ?? 0, e.seq));
  return new Set(events.filter((e) => e.type === 'approval.waiting' && e.sliceId !== undefined && str((e.data as Data)['action']) === 'export_packet' && (exportedAt.get(e.sliceId) ?? 0) > e.seq).map((e) => e.seq));
}

export function waitingFor(e: RunEvent): { kind: 'gate' | 'approval' | 'decision'; id: string; text: string; command: string | null; action: string | null } {
  const d = e.data as Data;
  const id = str(d['id']) ?? '';
  if (e.type === 'decision.queued') return { kind: 'decision', id, text: text(d['question'] ?? d['summary'] ?? id), command: null, action: null };
  const action = str(d['action']);
  const gate = action?.startsWith('gate:') === true;
  const humanOnly = action !== null && HUMAN_ONLY.includes(action);
  return {
    kind: gate ? 'gate' : 'approval', id, action,
    text: clean(`${gate ? `Gate ${action!.slice(5)}: approve` : 'Approve'} ${action ?? 'action'} on ${str(d['target']) ?? 'target'}`),
    command: humanOnly || id === '' ? null : `arcfactory approve ${clean(id)} --as <Name>`,
  };
}

/** The furthest station this run's log reached. */
function progressOf(runEvents: readonly RunEvent[], sliceId: string): { station: StationId; seq: number | undefined } {
  const mine = runEvents.filter((e) => e.sliceId === sliceId);
  const captured = lastOf(mine, (e) => e.type === 'candidate.captured');
  const after = (type: string) => lastOf(mine, (x) => x.type === type && (captured === undefined || x.seq > captured.seq));
  const exported = after('packet.exported');
  if (captured && exported) return { station: 'packet', seq: exported.seq };
  const repair = after('repair.requested');
  if (repair) return { station: 'repair', seq: repair.seq };
  const checker = after('checker.result');
  if (checker) return { station: 'checker', seq: checker.seq };
  const receipt = after('check.receipt');
  if (receipt) return { station: 'checks', seq: receipt.seq };
  if (captured) return { station: 'checks', seq: captured.seq };
  const maker = lastOf(mine, (e) => e.type === 'role.invoked' && (e.data as Data)['role'] === 'maker');
  if (maker) return { station: 'maker', seq: maker.seq };
  return { station: 'ready', seq: lastOf(mine, (e) => e.type === 'slice.admitted')?.seq };
}

function checkChips(status: StatusModel, events: readonly RunEvent[]): CheckChip[] {
  return status.checks.map((c) => {
    const seq = seqOfSource(c.source);
    const ev = seq === undefined ? undefined : events.find((e) => e.seq === seq);
    return {
      id: clean(c.id), state: c.state, word: CHECK_WORD[c.state], observedAt: c.observedAt, cause: c.cause === null ? null : clean(c.cause),
      receiptId: ev ? str((ev.data as Data)['id']) : null, cite: cite([seq], seq === undefined ? 'absence' : undefined),
    };
  });
}

const JUDGE_WORD: Record<JudgeView['verdict'], string> = {
  pass: 'passed', fail: 'failed', could_not_check: 'could not check (not a pass)', stale: 'stale: not bound to the approved suite', planned: 'not run yet', unavailable: 'receipt unavailable',
};
const JUDGE_CAUSES = ['judge_could_not_check', 'judge_suite_not_approved'];
const FAILURE_CATEGORIES = ['assertion_failed', 'timeout', 'exit_nonzero'];
const reqIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && REQUIREMENT_ID.test(x)).slice(0, 12) : []);

/**
 * The judge verdict of each judge check of the slice. The verdict word comes from the status model's own view of the check (so a pass is shown only for a
 * receipt bound to the approved suite digest); the receipt event adds only requirement ids, a code from the fixed vocabulary and coarse failure categories.
 * Every value is validated against its vocabulary, so nothing else a receipt might carry can reach the page.
 */
function judgeViews(ctx: SliceContext, slice: Slice, chips: readonly CheckChip[], events: readonly RunEvent[]): JudgeView[] | undefined {
  const defs = ctx.policy.checks.filter((c) => c.kind === 'judge' && c.judge !== undefined && slice.checkIds.includes(c.id));
  if (defs.length === 0) return undefined;
  return defs.map((def) => {
    const chip = chips.find((c) => c.id === clean(def.id));
    const seq = chip?.cite.seqs[0];
    const ev = seq === undefined ? undefined : events.find((e) => e.seq === seq);
    const d = (ev?.data ?? {}) as Data;
    const bound = d['judge'] !== null && typeof d['judge'] === 'object' ? (d['judge'] as Data) : {};
    const verdict: JudgeView['verdict'] = chip === undefined ? 'planned'
      : chip.state === 'pass' ? 'pass' : chip.state === 'fail' ? 'fail' : chip.state === 'blocked' ? 'could_not_check'
        : chip.state === 'stale' ? 'stale' : chip.state === 'unavailable' ? 'unavailable' : 'planned';
    const evidence = ctx.inputs.judgeSuites?.[def.judge!.suiteId];
    const fromEvidence = evidence !== undefined && evidence.state !== 'unreadable' ? reqIds(evidence.requirements) : [];
    const requirements = ev !== undefined && reqIds(bound['requirements']).length > 0 ? reqIds(bound['requirements']) : fromEvidence;
    const code = str(bound['reasonCode']);
    const cause = str(d['cause']);
    const reason = verdict !== 'could_not_check' ? null
      : code !== null && (JUDGE_REASON_CODES as readonly string[]).includes(code) ? code
        : cause !== null && JUDGE_CAUSES.includes(cause) ? cause : null;
    const unmet = verdict !== 'fail' || !Array.isArray(bound['unmet']) ? [] : (bound['unmet'] as unknown[]).flatMap((u) => {
      const o = u !== null && typeof u === 'object' ? (u as Data) : {};
      const id = str(o['requirementId']);
      const category = str(o['failureCategory']);
      return id !== null && REQUIREMENT_ID.test(id) && category !== null && FAILURE_CATEGORIES.includes(category) ? [{ requirementId: id, category }] : [];
    }).slice(0, 12);
    return { checkId: clean(def.id), verdict, word: JUDGE_WORD[verdict], requirements, reason, unmet, cite: chip?.cite ?? cite([], 'absence') };
  });
}

function attemptsOf(runEvents: readonly RunEvent[], sliceId: string): AttemptView[] {
  const byAttempt = new Map<number, RunEvent[]>();
  for (const e of runEvents) {
    if (e.sliceId !== sliceId || e.attempt === undefined) continue;
    if (!byAttempt.has(e.attempt)) byAttempt.set(e.attempt, []);
    byAttempt.get(e.attempt)!.push(e);
  }
  return [...byAttempt].sort(([a], [b]) => a - b).map(([n, list]) => {
    const cap1 = lastOf(list, (e) => e.type === 'candidate.captured');
    const checker = lastOf(list, (e) => e.type === 'checker.result');
    const repair = lastOf(list, (e) => e.type === 'repair.requested');
    const receipts = list.filter((e) => e.type === 'check.receipt').map((e) => {
      const d = e.data as Data;
      return { checkId: clean(str(d['checkId']) ?? '?'), state: clean(str(d['state']) ?? '?'), receiptId: str(d['id']) === null ? null : clean(str(d['id'])!), head: head7(str(d['candidateHead'])), seq: e.seq };
    });
    return {
      n, head: head7(str((cap1?.data as Data | undefined)?.['head'])), captured: cap1?.seq ?? null, receipts,
      checker: checker ? { verdict: clean(str((checker.data as Data)['verdict']) ?? '?'), seq: checker.seq } : null,
      repair: repair ? { seq: repair.seq, findings: Array.isArray((repair.data as Data)['findings']) ? ((repair.data as Data)['findings'] as unknown[]).length : 0 } : null,
      cite: cite([cap1?.seq, checker?.seq, repair?.seq, ...receipts.map((r) => r.seq)]),
    };
  });
}

function checkerView(status: StatusModel, events: readonly RunEvent[], sliceId: string, runId: string): FloorSlice['checker'] {
  const seq = seqOfSource(status.checker.source);
  const ev = seq === undefined ? lastOf(events, (e) => e.type === 'checker.result' && e.sliceId === sliceId && e.runId === runId) : events.find((e) => e.seq === seq);
  const d = (ev?.data ?? {}) as Data;
  const raw = Array.isArray(d['findings']) ? (d['findings'] as unknown[]) : [];
  const findings: FindingView[] = [];
  const counts = { blocker: 0, major: 0, minor: 0 };
  for (const f of raw) {
    if (!f || typeof f !== 'object') continue;
    const o = f as Data;
    const sev = str(o['severity']);
    if (sev !== 'blocker' && sev !== 'major' && sev !== 'minor') continue;
    counts[sev]++;
    if (findings.length < 12) findings.push({ id: text(o['id'], 40), severity: sev, summary: text(o['summary'], 280) });
  }
  const words: Record<StatusModel['checker']['state'], string> = { none: 'not run yet', pass: 'passed', fail: 'found problems', blocked: 'blocked', stale: 'result is for an older candidate' };
  return { state: status.checker.state, word: words[status.checker.state], counts, findings, blockedReason: str(d['blockedReason']) === null ? null : text(d['blockedReason']), cite: cite([ev?.seq], ev ? undefined : 'absence') };
}

function packetOf(runEvents: readonly RunEvent[], sliceId: string, head: string | null): FloorSlice['packet'] {
  const mine = runEvents.filter((e) => e.sliceId === sliceId);
  const gen = lastOf(mine, (e) => e.type === 'packet.generated' && (head === null || (e.data as Data)['head'] === head));
  const exp = lastOf(mine, (e) => e.type === 'packet.exported' && (head === null || (e.data as Data)['head'] === head));
  if (!gen && !exp) return null;
  const files = Array.isArray((gen?.data as Data | undefined)?.['files']) ? ((gen!.data as Data)['files'] as unknown[]) : [];
  const names = files.map((f) => (typeof f === 'string' ? f : f && typeof f === 'object' ? str((f as Data)['path']) : null)).filter((x): x is string => x !== null).slice(0, 8).map((x) => text(x, 80));
  const path = exp ? str((exp.data as Data)['directory']) : gen ? str((gen.data as Data)['dir']) : null;
  return { path: path === null ? null : text(path, 400), files: names, exported: exp !== undefined, cite: cite([gen?.seq, exp?.seq]) };
}

/** The last `pack.built` of each role in this run, in the order the roles first appear. */
function contextOf(runEvents: readonly RunEvent[], sliceId: string): FloorSlice['context'] {
  const latest = new Map<string, ContextPack>();
  for (const e of runEvents) {
    if (e.type !== 'pack.built' || e.sliceId !== sliceId) continue;
    const d = e.data as Data;
    const role = str(d['role']);
    if (role === null || typeof d['bytes'] !== 'number' || typeof d['budget'] !== 'number') continue;
    const omitted = Array.isArray(d['omitted']) ? (d['omitted'] as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 12).map((x) => text(x, 60)) : [];
    latest.set(text(role, 20), { role: text(role, 20), attempt: typeof e.attempt === 'number' ? e.attempt : null, bytes: d['bytes'], budget: d['budget'], omitted, seq: e.seq });
  }
  const packs = [...latest.values()];
  return packs.length === 0 ? undefined : { packs, cite: cite(packs.map((p) => p.seq)) };
}

const STOP = { cap: ['max_attempts', 'repeated_finding'], time: ['wall_clock'], door: ['plan_not_approved', 'boundary_not_verified', 'requirements_not_approved', 'scope_unresolved', 'pack_budget_too_small'] } as const;

/** A slice with at least one `slice.admitted` event: its state comes from its own log. */
export function admittedSlice(ctx: SliceContext, slice: Slice | null, id: string, domId: string): FloorSlice {
  const { policy, events } = ctx;
  const mine = events.filter((e) => e.sliceId === id || e.sliceId === undefined);
  const admitted = lastOf(mine, (e) => e.type === 'slice.admitted' && e.sliceId === id)!;
  const runId = admitted.runId;
  const runEvents = mine.filter((e) => e.runId === runId || e.sliceId === undefined);
  const labelEvent = lastOf(runEvents, (e) => e.type === 'slice.label' && e.sliceId === id);
  const labelRaw = str((labelEvent?.data as Data | undefined)?.['label']);
  const finishedEvent = lastOf(runEvents, (e) => e.type === 'run.finished' && e.sliceId === id);
  const stopReason = str((finishedEvent?.data as Data | undefined)?.['stopReason']) ?? str((labelEvent?.data as Data | undefined)?.['stopReason']);
  const attempt = Math.max(0, ...runEvents.filter((e) => e.sliceId === id && e.attempt !== undefined).map((e) => e.attempt!));

  const status = ctx.map
    ? projectStatus({ map: ctx.map, policy, events: mine, now: ctx.inputs.now, ...(ctx.inputs.judgeSuites ? { judgeSuites: ctx.inputs.judgeSuites } : {}), ...(ctx.inputs.signatureCheck ? { signatureCheck: ctx.inputs.signatureCheck } : {}), ...(ctx.inputs.boundary ? { boundary: ctx.inputs.boundary } : {}) })
    : null;
  const progress = progressOf(runEvents, id);
  const base = {
    id: clean(id), domId, title: slice ? clean(slice.title) : '(this slice is not in the project map)', owner: clean(slice?.owner ?? 'unknown'), dependsOn: (slice?.dependsOn ?? []).map(clean), ...coversOf(slice),
    risk: slice && ctx.map ? riskOf(ctx.map, slice) : { size: null, gates: [], triggers: [] },
    attempt: { n: attempt, max: policy.maxAttempts },
  };
  const gates = Array.isArray((admitted.data as Data)['requiredGates']) ? ((admitted.data as Data)['requiredGates'] as unknown[]).map((g) => clean(String(g))) : base.risk.gates;
  const risk = { ...base.risk, gates };

  // Not in the map, or no map: the log names a slice the plan does not.
  if (!slice || !ctx.map || !status) {
    return unplacedCard(base, risk, !slice ? 'the log has events for this slice but the project map does not list it' : 'there is no readable project map to place this slice in', cite([admitted.seq]));
  }
  if (labelRaw !== null && !KNOWN_LABELS.includes(labelRaw)) {
    return unplacedCard(base, risk, `the log records the label "${text(labelRaw, 60)}", which this version of the floor does not know (accepted, merged and deployed are not arcFactory labels)`, cite([labelEvent?.seq]), clean(labelRaw));
  }

  const candidate = status.candidate;
  const chips = checkChips(status, mine);
  const judge = judgeViews(ctx, slice, chips, mine);
  const checker = checkerView(status, mine, id, runId);
  const runState = status.slices.current?.run ?? 'running';
  const packet = packetOf(runEvents, id, candidate.head);
  const context = contextOf(runEvents, id);
  // An export approval still open in the log is moot once the packet was exported afterwards: the export is what it was waiting for.
  const moot = mootExportWaits(mine);
  const openWaiting = status.waiting.map((w) => ({ w, ev: mine.find((e) => e.seq === seqOfSource(w.source)) })).filter((x): x is { w: StatusModel['waiting'][number]; ev: RunEvent } => x.ev !== undefined && !moot.has(x.ev.seq));
  const failedChip = chips.find((c) => c.state === 'fail');
  const repairEvent = lastOf(runEvents, (e) => e.type === 'repair.requested' && e.sliceId === id);
  const captured = lastOf(runEvents, (e) => e.type === 'candidate.captured' && e.sliceId === id);
  const repairPending = repairEvent !== undefined && (captured === undefined || repairEvent.seq > captured.seq);
  const live = ctx.inputs.runActive;

  let state: FloorState | string;
  let why: Cite;
  let waiting: WaitingOn;
  const resume = (text1: string, c: Cite): WaitingOn => ({ kind: 'resume', text: text1, command: COMMANDS.resume, cite: c });
  const candCite = cite([seqOfSource(candidate.source)]);

  if (status.ready.claim === 'ready_for_owner_review') {
    state = packet?.exported ? 'packet_exported' : 'ready_for_owner_review';
    why = cite([labelEvent?.seq, seqOfSource(candidate.source), seqOfSource(status.checker.source)]);
    waiting = openWaiting[0] ? waitingFrom(openWaiting[0].ev) : state === 'packet_exported'
      ? { kind: 'none', text: 'The proof packet was exported. Accepting, merging and deploying stay with a person, outside arcFactory.', command: null, cite: packet!.cite }
      : { kind: 'review', text: 'A person reviews the candidate and its proof packet. arcFactory never merges or deploys.', command: `arcfactory release --slice ${clean(id)}`, cite: why };
  } else if (status.ready.claim === 'withdrawn') {
    state = 'stale';
    why = cite([labelEvent?.seq, seqOfSource(candidate.source)]);
    waiting = resume(`The ready label no longer holds: ${text(status.ready.reasons.join('; '), 200)}`, why);
  } else if (openWaiting.length > 0) {
    const first = waitingFrom(openWaiting[0]!.ev);
    state = stopReason === 'gate_open' || first.kind === 'gate' ? 'gate_open' : 'waiting';
    why = cite(openWaiting.map((x) => x.ev.seq));
    waiting = first;
  } else if (status.blocked.length > 0) {
    state = 'blocked';
    why = cite([seqOfSource(status.blocked[0]!.source)]);
    waiting = { kind: 'reconcile', text: clean(status.blocked[0]!.text), command: COMMANDS.resume, cite: why };
  } else if (runState === 'cancelled') {
    state = 'cancelled';
    why = cite([lastOf(runEvents, (e) => e.type === 'run.cancelled')?.seq]);
    waiting = resume('The run was cancelled. Resuming reconciles the workspace first and never repeats an effect.', why);
  } else if (labelRaw === 'blocked' && runState !== 'running') {
    const reasons = Array.isArray((labelEvent?.data as Data | undefined)?.['reasons']) ? ((labelEvent!.data as Data)['reasons'] as unknown[]).map((r) => text(r, 160)).join('; ') : text((labelEvent?.data as Data | undefined)?.['reason'], 300);
    why = cite([labelEvent?.seq, finishedEvent?.seq]);
    if (stopReason !== null && (STOP.cap as readonly string[]).includes(stopReason)) {
      state = 'repair_cap';
      waiting = { kind: 'owner', text: `The bounded repair stopped (${text(stopReason, 40)}). ${reasons}`.trim(), command: 'arcfactory resume --inspect', cite: why };
    } else if (stopReason !== null && (STOP.time as readonly string[]).includes(stopReason)) {
      state = 'timed_out';
      waiting = resume(`The slice ran out of wall-clock time. ${reasons}`.trim(), why);
    } else if (stopReason !== null && (STOP.door as readonly string[]).includes(stopReason)) {
      state = 'refused';
      waiting = stopReason === 'plan_not_approved'
        ? { kind: 'plan', text: `No maker started: ${reasons}`.trim(), command: PLAN_APPROVE, cite: why }
        : stopReason === 'boundary_not_verified'
          ? { kind: 'boundary', text: `No maker started: ${reasons}`.trim(), command: BOUNDARY_REPAIR, cite: why }
          : stopReason === 'requirements_not_approved'
            ? { kind: 'requirements', text: `No maker started: ${reasons}`.trim(), command: requirementsFix(ctx.requirements.state), cite: why }
            : { kind: 'owner', text: `No maker started: ${reasons}`.trim(), command: null, cite: why };
    } else {
      state = 'blocked';
      waiting = resume(`Blocked${stopReason ? ` (${text(stopReason, 40)})` : ''}. ${reasons}`.trim(), why);
    }
  } else if (repairPending && runState === 'running') {
    state = 'repairing';
    why = cite([repairEvent.seq]);
    waiting = { kind: 'none', text: `A bounded repair was requested (attempt ${attempt} of ${policy.maxAttempts}).`, command: null, cite: why };
  } else if (failedChip || status.checker.state === 'fail') {
    state = 'failed';
    why = failedChip ? failedChip.cite : checker.cite;
    waiting = resume(failedChip ? `Check ${failedChip.id} failed on the current candidate.` : 'The checker found problems with the current candidate.', why);
  } else if (candidate.state !== 'current') {
    state = runState === 'running' ? 'making' : 'in_progress';
    why = cite([candidate.state === 'invalidated' ? seqOfSource(candidate.source) : admitted.seq]);
    waiting = { kind: 'none', text: candidate.state === 'invalidated' ? 'The candidate was invalidated; the next capture starts a fresh set of receipts.' : 'The maker is writing a candidate.', command: null, cite: why };
  } else if (chips.some((c) => c.state !== 'pass')) {
    state = chips.some((c) => c.state === 'stale') && runState !== 'running' ? 'stale' : 'checking';
    why = cite([candCite.seqs[0], ...chips.map((c) => c.cite.seqs[0])]);
    waiting = { kind: 'none', text: `Checks still to pass on this candidate: ${chips.filter((c) => c.state !== 'pass').map((c) => c.id).join(', ')}.`, command: null, cite: why };
  } else if (status.checker.state === 'none' || status.checker.state === 'stale') {
    state = 'reviewing';
    why = cite([candCite.seqs[0], checker.cite.seqs[0]]);
    waiting = { kind: 'none', text: 'Every required check passed on this candidate; the fresh-context checker is next.', command: null, cite: why };
  } else {
    state = 'in_progress';
    why = cite([admitted.seq, labelEvent?.seq]);
    waiting = { kind: 'none', text: 'The controller is judging the candidate.', command: null, cite: why };
  }
  // A run the log shows as unfinished, with no process holding the writer lock, needs `resume`: the same step the status model names.
  if (live === false && runState === 'running' && waiting.kind === 'none') waiting = resume('The log shows this run unfinished and no process holds the writer lock.', why);

  const placement = placeState(state, progress.station);
  const info = isFloorState(state) ? STATES[state] : null;
  const attempts = attemptsOf(runEvents, id);
  const cites = cite([...why.seqs, ...waiting.cite.seqs, ...candCite.seqs, ...chips.flatMap((c) => c.cite.seqs), ...(judge ?? []).flatMap((j) => j.cite.seqs), ...checker.cite.seqs, ...(packet?.cite.seqs ?? []), ...(context?.cite.seqs ?? []), ...attempts.flatMap((a) => a.cite.seqs)]).seqs;
  return {
    ...base, risk, state, word: info?.word ?? clean(state), tone: info?.tone ?? 'idle', icon: info?.icon ?? 'ring', station: placement,
    unplacedReason: placement === 'unplaced' ? `the state "${clean(state)}" is not one this version of the floor knows` : null,
    stateCite: why, candidate: { state: candidate.state, head: head7(candidate.head), cite: candCite }, checks: chips, ...(judge ? { judge } : {}), proof: proofOf(chips, judge, checker), checker, waitingOn: waiting, packet, ...(context ? { context } : {}), attempts, cites,
  };
}

function waitingFrom(ev: RunEvent): WaitingOn {
  const w = waitingFor(ev);
  return { kind: w.kind, text: w.text, command: w.command, cite: cite([ev.seq]) };
}

function unplacedCard(base: Pick<FloorSlice, 'id' | 'domId' | 'title' | 'owner' | 'dependsOn' | 'covers' | 'attempt'>, risk: FloorSlice['risk'], reason: string, why: Cite, state = 'unknown'): FloorSlice {
  return {
    ...base, risk, state, word: state === 'unknown' ? 'Unknown' : state, tone: 'attention', icon: 'triangle', station: 'unplaced', unplacedReason: reason, stateCite: why,
    candidate: { state: 'none', head: null, cite: cite([], 'absence') }, checks: [],
    proof: { checked: [], notChecked: [{ what: 'everything on this slice', result: 'not shown: the slice is unplaced', cite: why }] },
    checker: { state: 'none', word: 'not shown', counts: { blocker: 0, major: 0, minor: 0 }, findings: [], blockedReason: null, cite: cite([], 'absence') },
    waitingOn: { kind: 'owner', text: reason, command: 'arcfactory status', cite: why }, packet: null, attempts: [], cites: why.seqs,
  };
}

/** A slice no run has admitted: a fact about the project map, so it cites the map, not the log. */
export function unstartedSlice(ctx: SliceContext, slice: Slice, domId: string, doneIds: ReadonlySet<string>): FloorSlice {
  const map = ctx.map!;
  const unmet = slice.dependsOn.filter((d) => !doneIds.has(d));
  const planBlocked = map.size === 'product' && !ctx.planApproved;
  const reqBlocked = ctx.requirements.used && !ctx.requirements.approved;
  const state: FloorState = unmet.length > 0 || planBlocked || reqBlocked ? 'not_started' : 'ready';
  const info = STATES[state];
  const mapCite = cite([], 'map');
  const judge = judgeViews(ctx, slice, [], []);
  const chips0: CheckChip[] = ctx.policy.checks.filter((c) => c.required && slice.checkIds.includes(c.id)).map((c) => ({ id: clean(c.id), state: 'planned' as const, word: 'planned', observedAt: null, cause: null, receiptId: null, cite: cite([], 'absence') }));
  const checker0: FloorSlice['checker'] = { state: 'none', word: 'not run yet', counts: { blocker: 0, major: 0, minor: 0 }, findings: [], blockedReason: null, cite: cite([], 'absence') };
  const waiting: WaitingOn = unmet.length > 0
    ? { kind: 'dependency', text: `Waits for ${unmet.map(clean).join(', ')} to be ready for owner review.`, command: null, cite: mapCite }
    : planBlocked
      ? { kind: 'plan', text: `Plan revision ${map.revision} is not approved, so no maker may run.`, command: PLAN_APPROVE, cite: mapCite }
      : reqBlocked
        ? { kind: 'requirements', text: `The requirements ledger is not approved (${ctx.requirements.state.replace(/_/g, ' ')}), so no maker may run.`, command: requirementsFix(ctx.requirements.state), cite: mapCite }
      : { kind: 'start', text: 'Nobody has started this slice. Every dependency is ready for owner review.', command: `${COMMANDS.start(clean(slice.id))}`, cite: mapCite };
  return {
    id: clean(slice.id), domId, title: clean(slice.title), owner: clean(slice.owner), dependsOn: slice.dependsOn.map(clean), ...coversOf(slice), risk: riskOf(map, slice),
    state, word: info.word, tone: info.tone, icon: info.icon, station: placeState(state, 'ready'), unplacedReason: null, stateCite: mapCite,
    attempt: { n: 0, max: ctx.policy.maxAttempts },
    candidate: { state: 'none', head: null, cite: cite([], 'absence') },
    checks: chips0,
    ...(judge ? { judge } : {}),
    proof: proofOf(chips0, judge, checker0),
    checker: checker0,
    waitingOn: waiting, packet: null, attempts: [], cites: [],
  };
}

