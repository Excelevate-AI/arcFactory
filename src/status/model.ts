import { digestOf } from '../domain/digest.ts';
import type { CheckDefinition, Iso, RunEvent, Slice, SliceLabel } from '../domain/types.ts';
import { sanitize } from '../packet/index.ts';
import { describeEvidence, describeRequirement } from '../boundary/enforce.ts';
import type { BoundaryEvidence } from '../boundary/enforce.ts';
import { planApprovalState } from '../plan/index.ts';
import { describeRequirements, REQUIREMENTS_CHECK } from '../requirements/evidence.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import { shortDigest } from '../requirements/schema.ts';
import { forgedReasonText, openWaiting, readApprovalLedger } from '../policy/index.ts';
import type { ForgedReason } from '../policy/index.ts';
import type { StatusInput, StatusModel } from './types.ts';

/** Why a signed-looking record was ignored, in the words status has always used for the two original reasons. */
const reasonWhy = (reason: ForgedReason, otherwise: string): string => (reason === 'bad_signature' ? otherwise : reason === 'key_unrecorded' ? 'the approval key has no creation record' : forgedReasonText(reason));

export const MAP_FILE = 'docs/arcfactory/map.json';
export const COMMANDS = {
  resume: 'arcfactory resume',
  start: (sliceId: string) => `arcfactory run ${sliceId}`,
} as const;

type Data = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const clean = (s: string): string => sanitize(s).trim();
const short = (sha: string): string => sha.slice(0, 7);
const at = (e: RunEvent): string => `event ${e.seq}`;

function lastOf(events: readonly RunEvent[], pred: (e: RunEvent) => boolean): RunEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (pred(events[i]!)) return events[i];
  return undefined;
}

function plannedOrder(slices: readonly Slice[]): string[] {
  const placed = new Set<string>();
  const order: string[] = [];
  while (order.length < slices.length) {
    const next = slices.find((s) => !placed.has(s.id) && s.dependsOn.every((d) => placed.has(d)));
    if (!next) return slices.map((s) => s.id);
    placed.add(next.id);
    order.push(next.id);
  }
  return order;
}

const RECEIPT_STATES: readonly string[] = ['pass', 'fail', 'blocked'];

interface Receipt { event: RunEvent; checkId: string; head: string; state: 'pass' | 'fail' | 'blocked'; startedAt: Iso; definitionDigest: string | null; cause: string | null; id: string | null; judgeSuiteDigest: string | null }

function readReceipt(e: RunEvent): Receipt | null {
  const d = e.data as Data;
  const checkId = str(d['checkId']); const head = str(d['candidateHead']); const state = str(d['state']); const startedAt = str(d['startedAt']);
  if (!checkId || !head || !state || !RECEIPT_STATES.includes(state) || !startedAt || Number.isNaN(Date.parse(startedAt))) return null;
  const judge = d['judge'];
  const judgeVerdict = judge && typeof judge === 'object' ? str((judge as Data)['verdict']) : null;
  const judgeSuiteDigest = judge && typeof judge === 'object' && judgeVerdict === 'pass' ? str((judge as Data)['suiteDigest']) : null;
  return { event: e, checkId, head, state: state as Receipt['state'], startedAt, definitionDigest: str(d['definitionDigest']), cause: str(d['cause']), id: str(d['id']), judgeSuiteDigest };
}

/** ADR-004: the boundary state is always stated, verified or not, with when a receipt is required for this project. */
function boundaryView(evidence: BoundaryEvidence | undefined, repositoryClass: StatusInput['policy']['repositoryClass']): StatusModel['boundary'] {
  const required = describeRequirement(repositoryClass);
  const verified = evidence?.verified === true;
  return {
    verified, reason: evidence === undefined ? 'not_supplied' : evidence.verified ? null : evidence.reason,
    line: `Boundary: ${describeEvidence(evidence)}. ${required}`, required,
    source: evidence?.verified === true ? `event ${evidence.seq}` : 'no current passing boundary.receipt',
  };
}

/** The requirements-ledger block: present only when the map opts in. `key` is the approval-key line, so an approval nobody can verify is not read as one. */
function requirementsView(map: NonNullable<StatusInput['map']>, evidence: RequirementsEvidence | undefined, ledger: ReturnType<typeof readApprovalLedger>): StatusModel['requirements'] {
  const view = describeRequirements(evidence);
  const kt = ledger.keyTrust;
  const key = kt?.state === 'recorded' ? `Approval key ${kt.fingerprint}, created by arcfactory init at ${kt.createdAt}.`
    : ledger.keyProblem !== null ? `Approval key NOT trusted: ${ledger.keyProblem}.` : 'Approval key not checked by this view.';
  const e = evidence;
  return {
    state: view.state, path: map.requirements!.file, counts: e?.state === 'approved' ? e.counts : null, approver: e?.state === 'approved' ? e.approval.approver : null,
    digest: e !== undefined && e.state !== 'unreadable' ? shortDigest(e.digest) : null, line: clean(view.line), key: clean(key),
    source: e?.state === 'approved' ? `event ${e.approval.seq}` : e === undefined ? 'no requirements evidence supplied' : map.requirements!.file,
  };
}

/** ` Options: 1) a 2) b` for a decision that carries options (answer with "arcfactory answer <id> <number>"), else nothing. */
function optionsText(v: unknown): string {
  if (!Array.isArray(v)) return '';
  const o = v.filter((x): x is string => typeof x === 'string');
  return o.length === 0 ? '' : ` Options: ${o.map((x, i) => `${i + 1}) ${x}`).join(' ')} (answer with "arcfactory answer <id> <number>")`;
}

export function projectStatus(input: StatusInput): StatusModel {
  const { map, policy } = input;
  const events = [...input.events].sort((a, b) => a.seq - b.seq);
  const warnings: string[] = [];

  // ---- 1. outcome and plan
  // The plan is approved only by a signed record for this exact revision and content (N12); the block in map.json is display only.
  const ledger = readApprovalLedger(events, input.signatureCheck);
  const approval = map?.approval ?? null;
  const plan = map === null ? null : planApprovalState(map, ledger.planApprovals);
  const approved = plan !== null && plan.approved;
  if (map !== null && approval !== null && plan !== null && !plan.approved) {
    warnings.push(`${MAP_FILE} carries an approval block that no signed record backs, so the plan is not approved: ${plan.reason}`);
  }
  const outcome: StatusModel['outcome'] = {
    text: map ? clean(map.outcome) : null,
    planRevision: map?.revision ?? null,
    approval: {
      state: map === null ? 'missing' : approved ? 'approved' : 'proposal',
      approver: plan !== null && plan.approved ? plan.record.approver : null,
      approvedRevision: plan !== null && plan.approved ? plan.record.revision : approval?.planRevision ?? null,
    },
    source: MAP_FILE,
    unavailable: map !== null && input.sourceTimes?.[MAP_FILE]?.available === false,
  };

  // ---- current slice
  const labelEvent = (id: string) => lastOf(events, (x) => x.type === 'slice.label' && x.sliceId === id);
  const labelOf = (id: string): SliceLabel | null => (str((labelEvent(id)?.data as Data | undefined)?.['label']) as SliceLabel | null) ?? null;
  const admitted = lastOf(events, (e) => e.type === 'slice.admitted' && e.sliceId !== undefined);
  const currentSlice = admitted && map ? map.slices.find((s) => s.id === admitted.sliceId) ?? null : null;
  const sliceId = currentSlice?.id;
  const runState = (() => {
    if (!admitted) return 'not_started' as const;
    const isLifecycle = (x: RunEvent): boolean => x.runId === admitted.runId
      && (x.type === 'run.started' || x.type === 'run.finished' || x.type === 'run.cancelled' || (x.type === 'note' && (x.data as Data)['kind'] === 'run.resumed'));
    const life = events.filter(isLifecycle);
    const last = life.at(-1);
    if (last?.type === 'run.cancelled') return 'cancelled' as const;
    if (last?.type === 'run.finished') {
      // The controller writes run.cancelled and then run.finished(stopReason: cancelled); finishing is not un-cancelling.
      const cancelled = (last.data as Data)['stopReason'] === 'cancelled' || life.at(-2)?.type === 'run.cancelled';
      return cancelled ? 'cancelled' as const : 'finished' as const;
    }
    return 'running' as const;
  })();

  // ---- 3. candidate
  const captures = sliceId ? events.filter((e) => e.type === 'candidate.captured' && e.sliceId === sliceId && str((e.data as Data)['head'])) : [];
  const captured = captures.at(-1);
  const head = captured ? str((captured.data as Data)['head']) : null;
  const invalidation = captured
    ? lastOf(events, (e) => e.type === 'candidate.invalidated' && e.sliceId === sliceId && e.seq > captured.seq
      && (str((e.data as Data)['head']) === null || str((e.data as Data)['head']) === head))
    : undefined;
  const candidateEvent = lastOf(events, (e) => (e.type === 'candidate.captured' || e.type === 'candidate.invalidated') && e.sliceId === sliceId);
  const candidate: StatusModel['candidate'] = captured && head
    ? {
      state: invalidation ? 'invalidated' : 'current', attempt: captured.attempt ?? null, base: str((captured.data as Data)['base']), head,
      supersededHeads: [...new Set(captures.map((e) => str((e.data as Data)['head'])!).filter((h) => h !== head))],
      source: at(invalidation ?? captured),
    }
    : { state: 'none', attempt: null, base: null, head: null, supersededHeads: [], source: 'no candidate.captured event' };

  // ---- 4. checks
  const sliceChecks = policy.checks.filter((c) => c.required && (currentSlice ? currentSlice.checkIds.includes(c.id) : true));
  const receipts: Receipt[] = [];
  for (const e of events) {
    if (e.type !== 'check.receipt' || (sliceId !== undefined && e.sliceId !== sliceId)) continue;
    const r = readReceipt(e);
    if (r) receipts.push(r); else warnings.push(`event ${e.seq} check.receipt ignored: malformed receipt`);
  }
  const checks: StatusModel['checks'] = sliceChecks.map((def) => checkView(def, receipts, candidate, input.sourceTimes ?? {}, input.judgeSuites));

  // ---- checker
  const checkerEvent = sliceId ? lastOf(events, (e) => e.type === 'checker.result' && e.sliceId === sliceId) : undefined;
  const checker: StatusModel['checker'] = (() => {
    if (!checkerEvent) return { state: 'none' as const, source: 'no checker.result event' };
    const d = checkerEvent.data as Data;
    const verdict = str(d['verdict']);
    if (!verdict || !['pass', 'fail', 'blocked'].includes(verdict)) { warnings.push(`event ${checkerEvent.seq} checker.result ignored: malformed verdict`); return { state: 'none' as const, source: at(checkerEvent) }; }
    if (candidate.state !== 'current' || str(d['candidateHead']) !== candidate.head) return { state: 'stale' as const, source: at(checkerEvent) };
    return { state: verdict as 'pass' | 'fail' | 'blocked', source: at(checkerEvent) };
  })();

  // ---- 5. waiting decisions
  // N10: a key nobody recorded (or one replaced after init) makes every approval unverifiable; say why once, with the repair.
  if (ledger.keyProblem !== null) warnings.push(`approvals cannot be verified: ${ledger.keyProblem}. Run "arcfactory init --rotate-key" to move that key aside and start a recorded one; approvals signed by the old key stay unverifiable.`);
  for (const f of ledger.forgedPlans) warnings.push(`event ${f.seq} plan.approved ignored: ${f.reason} (${reasonWhy(f.reason, 'not signed by this machine for the current format')}; it approves nothing)`);
  for (const f of ledger.forged) warnings.push(`event ${f.seq} approval.granted ignored: ${f.reason} (${reasonWhy(f.reason, 'not signed by this machine')}; it settles nothing and is not an approval)`);
  for (const f of ledger.forgedJudgeSuites) warnings.push(`event ${f.seq} judge.suite.approved ignored: ${f.reason} (${reasonWhy(f.reason, 'not signed by this machine for the current format')}; it approves nothing)`);
  for (const f of ledger.forgedRequirements) warnings.push(`event ${f.seq} requirements.approved ignored: ${f.reason} (${reasonWhy(f.reason, 'not signed by this machine for the current format')}; it approves nothing)`);
  const waiting: StatusModel['waiting'] = [];
  for (const e of openWaiting(events, ledger)) {
    const d = e.data as Data;
    const id = str(d['id'])!;
    const owner = str(d['owner']) ?? currentSlice?.owner ?? approval?.approver ?? 'owner';
    if (e.type === 'decision.queued') waiting.push({ id, kind: 'decision', text: clean(`${str(d['question']) ?? str(d['summary']) ?? id}${optionsText(d['options'])}`), owner: clean(owner), source: at(e) });
    if (e.type === 'approval.waiting') waiting.push({ id, kind: 'approval', text: clean(`approve ${str(d['action']) ?? 'action'} on ${str(d['target']) ?? 'target'}`), owner: clean(owner), source: at(e) });
  }

  // ---- pending external effects (intent without confirmation)
  const effectState = new Map<string, { intent: RunEvent; confirmed: boolean; unknown: boolean; instruction: string | null }>();
  for (const e of events) {
    const key = e.idempotencyKey;
    if (!key) continue;
    if (e.type === 'effect.intended' && !effectState.has(key)) effectState.set(key, { intent: e, confirmed: false, unknown: false, instruction: null });
    else if (e.type === 'effect.confirmed' && effectState.has(key)) effectState.get(key)!.confirmed = true;
    else if (e.type === 'effect.unknown' && effectState.has(key)) { const st = effectState.get(key)!; st.unknown = true; st.instruction = str((e.data as Data)['instruction']) ?? st.instruction; }
  }
  const blocked: StatusModel['blocked'] = [];
  /** Per blocked key: set when only the owner can resolve it (the outcome is unknown and resume cannot read it back). */
  const ownerFix = new Map<string, { kind: string; target: string; instruction: string | null }>();
  for (const [key, st] of effectState) {
    if (st.confirmed) continue;
    const d = st.intent.data as Data;
    const what = `${clean(str(d['kind']) ?? 'effect')} on ${clean(str(d['target']) ?? 'unknown target')}`;
    if (st.unknown) ownerFix.set(clean(key), { kind: clean(str(d['kind']) ?? 'effect'), target: clean(str(d['target']) ?? 'unknown target'), instruction: st.instruction === null ? null : clean(st.instruction) });
    blocked.push({ kind: 'effect', what, text: `${what} ${st.unknown ? 'has an unknown outcome' : 'was intended but never confirmed'}`, key: clean(key), source: at(st.intent) });
  }

  // ---- ready claim: status never grants it; it can only carry the controller's verdict and withdraw it
  const disqualifiers: string[] = [];
  if (candidate.state === 'none') disqualifiers.push('no candidate has been captured');
  if (candidate.state === 'invalidated') disqualifiers.push('candidate is invalidated');
  for (const c of checks) if (c.state !== 'pass') disqualifiers.push(`check ${c.id} is ${c.state}`);
  if (checks.length === 0) disqualifiers.push('no required check is configured');
  if (outcome.unavailable) disqualifiers.push(`${MAP_FILE} is unavailable`);
  for (const b of blocked) disqualifiers.push(`${b.what} is unresolved`);
  if (checker.state !== 'pass') disqualifiers.push(checker.state === 'none' ? 'no checker result' : `checker result is ${checker.state}`);
  let claimed = false;
  let stalenessNote: string | null = null;
  if (input.readiness) claimed = input.readiness.state === 'ready_for_owner_review';
  else if (currentSlice) {
    const label = labelEvent(currentSlice.id);
    if (label && labelOf(currentSlice.id) === 'ready_for_owner_review') {
      claimed = true;
      if (candidateEvent && candidateEvent.seq > label.seq) stalenessNote = `ready label (event ${label.seq}) predates the candidate change (event ${candidateEvent.seq})`;
    }
  }
  const ready: StatusModel['ready'] = !claimed
    ? { claim: 'not_ready', reasons: input.readiness ? [...input.readiness.reasons] : [] }
    : disqualifiers.length > 0 || stalenessNote
      ? { claim: 'withdrawn', reasons: [...(stalenessNote ? [stalenessNote] : []), ...disqualifiers] }
      : { claim: 'ready_for_owner_review', reasons: [] };

  // ---- 2. slices
  const sliceLabel: SliceLabel = ready.claim === 'ready_for_owner_review' ? 'ready_for_owner_review'
    : ready.claim === 'withdrawn' ? 'stale'
    : (() => {
      const l = currentSlice ? labelOf(currentSlice.id) : null;
      if (l && l !== 'ready_for_owner_review' && l !== 'stale') return l;
      return blocked.length > 0 || checks.some((c) => c.state === 'blocked') ? 'blocked' : 'in_progress';
    })();
  const doneIds = (map?.slices ?? [])
    .filter((s) => (s.id === currentSlice?.id ? ready.claim === 'ready_for_owner_review' : labelOf(s.id) === 'ready_for_owner_review'))
    .map((s) => s.id);
  let next: StatusModel['slices']['next'] = null;
  if (map) {
    const order = plannedOrder(map.slices);
    const first = map.slices
      .filter((s) => s.id !== currentSlice?.id && !doneIds.includes(s.id) && s.dependsOn.every((d) => doneIds.includes(d)))
      .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))[0];
    if (first) next = { id: first.id, title: first.title, blockedBy: approved || map.size !== 'product' ? null : 'plan not approved', ...(first.covers && first.covers.length > 0 ? { covers: [...first.covers] } : {}) };
  }

  const requirements = map?.requirements ? requirementsView(map, input.requirements, ledger) : undefined;
  const reqState = requirements?.state;
  // 6a. a map that opts in cannot start its next slice until the requirements are approved (the same refusal `run` gives)
  const reqBlocked = reqState === 'not_approved' || reqState === 'stale' || reqState === 'forged';
  const reqBroken = reqState === 'problems' || reqState === 'unreadable';

  // ---- 6. next owner and action: exactly one, chosen by a fixed precedence
  const resume = `Run "${COMMANDS.resume}"`;
  const ownerOf = currentSlice?.owner ?? map?.slices[0]?.owner ?? approval?.approver ?? 'owner';
  const listOf = (state: (c: StatusModel['checks'][number]) => boolean) => checks.filter(state);
  const failed = listOf((c) => c.state === 'fail');
  const blockedChecks = listOf((c) => c.state === 'blocked');
  const unavailable = listOf((c) => c.state === 'unavailable');
  const stale = listOf((c) => c.state === 'stale');
  const planned = listOf((c) => c.state === 'planned');
  const ids = (list: StatusModel['checks']) => list.map((c) => c.id).join(', ');
  const here = currentSlice ? at(admitted!) : MAP_FILE;
  let nextAction: StatusModel['next'];
  if (!map) nextAction = { owner: 'owner', action: `Create the project map at ${MAP_FILE} (run "arcfactory start").`, source: MAP_FILE };
  else if (blocked[0]) {
    // Resume reconciles what it can read back. An effect it already marked unknown needs a human to look: say exactly what.
    const fix = ownerFix.get(blocked[0].key);
    nextAction = fix
      ? {
        owner: ownerOf, source: blocked[0].source,
        action: `Reconcile ${fix.kind} on ${fix.target} by hand (effect key ${blocked[0].key}): ${fix.instruction ?? `verify whether it happened; arcFactory cannot read this effect back and never repeats it. Then run "${COMMANDS.resume}".`}`,
      }
      : { owner: 'controller', action: `${resume} to reconcile ${blocked[0].what} (key ${blocked[0].key}) before anything else.`, source: blocked[0].source };
  }
  else if (outcome.unavailable) nextAction = { owner: 'owner', action: `Restore ${MAP_FILE} (it is the source of the outcome and plan), then run "arcfactory status" again.`, source: MAP_FILE };
  else if (waiting[0]) nextAction = { owner: waiting[0].owner, action: `Answer "${waiting[0].text}"`, source: waiting[0].source };
  else if (map.size === 'product' && !approved) {
    nextAction = {
      owner: ownerOf, source: MAP_FILE,
      action: `Review plan revision ${map.revision} and approve it with "arcfactory plan approve --as <Name>" (${plan !== null && !plan.approved ? plan.reason : 'not approved'}); no maker runs until a signed approval exists.`,
    };
  } else if (!currentSlice && next && (reqBlocked || reqBroken)) {
    nextAction = reqBlocked
      ? { owner: ownerOf, source: requirements!.path, action: `Review ${requirements!.path} and approve it with "arcfactory requirements approve --as <Name>" (${reqState === 'stale' ? 'it changed since it was approved' : reqState === 'forged' ? 'a record did not verify' : 'no signed approval'}); no maker runs until a signed approval of its current content exists.` }
      : { owner: ownerOf, source: requirements!.path, action: `Fix the requirements ledger: run "${REQUIREMENTS_CHECK}" and repair each listed problem, then approve the requirements; no maker runs until then.` };
  } else if (!currentSlice) {
    nextAction = next
      ? { owner: map.slices.find((s) => s.id === next!.id)!.owner, action: `Start slice ${next.id} with "${COMMANDS.start(next.id)}".`, source: MAP_FILE }
      : { owner: ownerOf, action: 'Every slice is ready for owner review. Merge and deploy remain human actions; arcFactory never performs them.', source: MAP_FILE };
  } else if (candidate.state === 'none') nextAction = { owner: 'controller', action: `${resume} to continue slice ${currentSlice.id}.`, source: here };
  else if (candidate.state === 'invalidated' || stale.length > 0) nextAction = { owner: 'controller', action: `${resume} to re-run checks on the current candidate.`, source: candidate.source };
  else if (failed.length > 0) nextAction = { owner: 'controller', action: `${resume}: a bounded repair starts from failed check${failed.length > 1 ? 's' : ''} ${ids(failed)}.`, source: failed[0]!.source };
  else if (blockedChecks.length > 0) {
    const cause = blockedChecks[0]!.cause;
    if (cause === 'ci_stale') nextAction = { owner: currentSlice.owner, action: `Re-run CI for check ${ids(blockedChecks)} on the current candidate: its result is stale. Then run "${COMMANDS.resume}".`, source: blockedChecks[0]!.source };
    else nextAction = { owner: currentSlice.owner, action: `Fix blocked check${blockedChecks.length > 1 ? 's' : ''} ${ids(blockedChecks)}${cause ? ` (${cause})` : ''}, then run "${COMMANDS.resume}".`, source: blockedChecks[0]!.source };
  } else if (unavailable.length > 0) nextAction = { owner: 'controller', action: `${resume} to re-run check${unavailable.length > 1 ? 's' : ''} ${ids(unavailable)}: the receipt is unavailable.`, source: unavailable[0]!.source };
  else if (planned.length > 0) nextAction = { owner: 'controller', action: `${resume} to run the planned checks: ${ids(planned)}.`, source: candidate.source };
  else if (checker.state === 'none' || checker.state === 'stale') nextAction = { owner: 'controller', action: `${resume} to start the independent checker.`, source: checker.source };
  else if (checker.state !== 'pass') nextAction = { owner: 'controller', action: `${resume}: the checker reported ${checker.state}, so a bounded repair or review follows.`, source: checker.source };
  else if (ready.claim === 'ready_for_owner_review') {
    nextAction = next || doneIds.length < map.slices.length
      ? { owner: currentSlice.owner, action: `Review candidate ${short(candidate.head!)} and decide whether to accept it; arcFactory never merges or deploys.`, source: candidate.source }
      : { owner: ownerOf, action: 'Every slice is ready for owner review. Merge and deploy remain human actions; arcFactory never performs them.', source: candidate.source };
  } else nextAction = { owner: 'controller', action: `${resume} to continue slice ${currentSlice.id}.`, source: here };

  // ---- 7. source time
  const latest = events.at(-1);
  return {
    schema: 'arcfactory.status/1',
    projectId: policy.projectId,
    outcome,
    slices: {
      current: currentSlice
        ? { id: currentSlice.id, title: clean(currentSlice.title), label: sliceLabel, run: runState, source: admitted ? at(admitted) : MAP_FILE, ...(currentSlice.covers && currentSlice.covers.length > 0 ? { covers: currentSlice.covers.map(clean) } : {}) }
        : null,
      next,
      doneIds,
    },
    candidate,
    checks,
    checker,
    ready,
    waiting,
    blocked,
    next: nextAction,
    boundary: boundaryView(input.boundary, policy.repositoryClass),
    ...(requirements ? { requirements } : {}),
    sourceTime: {
      latestEventAt: latest?.ts ?? null, latestEventSeq: latest?.seq ?? null, checkedAt: input.now,
      sources: Object.entries(input.sourceTimes ?? {}).map(([source, v]) => ({ source, available: v.available, at: v.at ?? null })),
    },
    warnings,
  };
}

function checkView(def: CheckDefinition, receipts: readonly Receipt[], candidate: StatusModel['candidate'], times: NonNullable<StatusInput['sourceTimes']>, judgeSuites?: StatusInput['judgeSuites']): StatusModel['checks'][number] {
  const mine = receipts.filter((r) => r.checkId === def.id);
  const newest = (list: readonly Receipt[]): Receipt | undefined =>
    list.reduce<Receipt | undefined>((best, r) => {
      if (!best) return r;
      const d = Date.parse(r.startedAt) - Date.parse(best.startedAt);
      // Latest by start time; on a tie the non-pass receipt wins so a pass can never mask a failure.
      return d > 0 || (d === 0 && r.state !== 'pass') ? r : best;
    }, undefined);
  const digest = digestOf(def);
  // A judge pass is shown only when it is bound to the suite digest the owner approved now (fail closed: no evidence, no pass). The image id is checked by the controller's readiness, not here.
  const approvedJudge = def.kind === 'judge' ? judgeSuites?.[def.judge?.suiteId ?? ''] : undefined;
  const judgeOk = (r: Receipt): boolean => def.kind !== 'judge' || r.state !== 'pass' || (approvedJudge?.state === 'approved' && r.judgeSuiteDigest === approvedJudge.digest);
  const current = candidate.state === 'current'
    ? mine.filter((r) => r.head === candidate.head && (r.definitionDigest === null || r.definitionDigest === digest) && judgeOk(r))
    : [];
  const hit = newest(current);
  if (hit && times[hit.id ? `receipt:${hit.id}` : `event:${hit.event.seq}`]?.available === false) {
    return { id: def.id, state: 'unavailable', observedAt: hit.startedAt, cause: null, source: at(hit.event) };
  }
  if (hit) return { id: def.id, state: hit.state, observedAt: hit.startedAt, cause: hit.cause, source: at(hit.event) };
  const old = newest(mine);
  if (old) return { id: def.id, state: 'stale', observedAt: old.startedAt, cause: null, source: at(old.event) };
  return { id: def.id, state: 'planned', observedAt: null, cause: null, source: 'planned, no receipt yet' };
}
