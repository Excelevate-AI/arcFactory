// The factory floor's model: a pure function of what the existing readers return. It reads no file, opens no store and calls no model.
import { digestOf } from '../domain/digest.ts';
import type { RunEvent, Slice } from '../domain/types.ts';
import { REASON_TEXT } from '../boundary/enforce.ts';
import { projectStatus, MAP_FILE } from '../status/model.ts';
import type { StatusModel } from '../status/index.ts';
import { readApprovalLedger } from '../policy/index.ts';
import { planApprovalState } from '../plan/index.ts';
import { STATION_INFO, STATIONS, UNPLACED } from './stations.ts';
import { admittedSlice, clean, mootExportWaits, unstartedSlice, waitingFor } from './slice.ts';
import type { SliceContext } from './slice.ts';
import type { Cite, FloorInputs, FloorModel, FloorSlice } from './types.ts';

export type { FloorInputs, FloorModel, FloorSlice } from './types.ts';

/** Always on the page. Built here, not taken from an input, so nothing a caller passes can drop it. */
export const GATE4_SENTENCE = 'Release Gate 4 (boundary) is not met: arcFactory has not verified that a maker is contained, and the owner accepted that only for a first internal trial (ADR-004).';
export const ALPHA_SENTENCE = 'Alpha: your own repositories only. Not safe for client code or unattended runs.';
export const SIMULATED_SENTENCE = 'SIMULATED DEMO DATA: every record on this page comes from a labelled synthetic fixture, not from a real project run.';

const cite = (seqs: Iterable<number | undefined>, basis?: Cite['basis']): Cite => ({
  seqs: [...new Set([...seqs].filter((n): n is number => typeof n === 'number'))].sort((a, b) => a - b), ...(basis ? { basis } : {}),
});
const seqOfSource = (source: string): number | undefined => { const m = /^event (\d+)$/.exec(source); return m ? Number(m[1]) : undefined; };
const DONE = ['ready_for_owner_review', 'packet_exported'];

/** The exact command the status model's next action quotes ("arcfactory ..."), or null when it names none. One source of truth: the sentence. */
export function commandIn(action: string): string | null {
  const m = /"(arcfactory [^"\n]+)"/.exec(action);
  return m ? m[1]! : null;
}

const upper = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

function domIdFor(id: string, taken: Set<string>): string {
  const base = `slice-${id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'x'}`;
  let out = base;
  for (let n = 2; taken.has(out); n++) out = `${base}-${n}`;
  taken.add(out);
  return out;
}

/** The status model says "Answer ..." for a waiting approval; the command that answers it is `approve <id>`, derived from the same event (never for merge or deploy). */
function approveCommandFor(events: readonly RunEvent[], seq: number | undefined): string | null {
  const e = seq === undefined ? undefined : events.find((x) => x.seq === seq);
  return e && e.type === 'approval.waiting' ? waitingFor(e).command : null;
}

function bannerOf(i: FloorInputs, status: StatusModel, events: readonly RunEvent[], lastApprovalSeq: number | undefined): FloorModel['banner'] {
  const b = i.boundary;
  const verified = b?.verified === true;
  const simulatedRunner = b?.verified === true && b.simulated;
  const boundary: FloorModel['banner']['boundary'] = {
    verified, simulated: simulatedRunner,
    headline: verified ? 'Boundary verified for this runner' : 'Boundary NOT VERIFIED',
    reason: b === undefined ? upper(REASON_TEXT.not_supplied) : b.verified ? null : upper(REASON_TEXT[b.reason]),
    detail: `${verified ? status.boundary.line : status.boundary.required}${simulatedRunner ? ' SIMULATED: the measured runner was a test double, not a real one.' : ''}`,
    required: status.boundary.required,
    cite: b?.verified === true ? cite([b.seq]) : cite([], 'absence'),
  };
  const a = status.outcome.approval;
  const planEvent = a.state === 'approved'
    ? [...events].reverse().find((e) => e.type === 'plan.approved' && (e.data as Record<string, unknown>)['revision'] === a.approvedRevision && (e.data as Record<string, unknown>)['approver'] === a.approver)
    : undefined;
  const plan: FloorModel['banner']['plan'] = a.state === 'approved'
    ? { state: 'approved', headline: `Plan revision ${a.approvedRevision} approved`, detail: `Signed by ${clean(a.approver ?? 'unknown')}. A maker may start on this exact revision.`, cite: cite([planEvent?.seq]) }
    : a.state === 'proposal'
      ? { state: 'proposal', headline: `Plan revision ${status.outcome.planRevision ?? '-'} is a proposal`, detail: 'No signed approval matches this revision, so a Product maker cannot start.', cite: cite([], 'absence') }
      : { state: 'missing', headline: 'No project map yet', detail: `There is no ${MAP_FILE}; "arcfactory start" creates one.`, cite: cite([], 'map') };
  const k = i.approvalKey;
  const keyEvent = (fp: string) => [...events].reverse().find((e) => e.type === 'key.created' && (e.data as Record<string, unknown>)['fingerprint'] === fp);
  const key: FloorModel['banner']['key'] = k === undefined
    ? { state: 'unchecked', headline: 'Approval key not checked', detail: 'This view was not given the key state, so it says nothing about approvals.', cite: cite([], 'absence') }
    : k.state === 'recorded'
      ? { state: 'recorded', headline: `Approval key ${k.fingerprint} recorded`, detail: `Created by arcfactory init at ${k.createdAt}. Approvals signed by it can be honoured.`, cite: cite([keyEvent(k.fingerprint)?.seq]) }
      : k.state === 'none'
        ? { state: 'none', headline: 'No approval key yet', detail: 'Nothing can be approved until the owner runs "arcfactory init".', cite: cite([], 'absence') }
        : k.state === 'unreadable'
          ? { state: 'unreadable', headline: 'Approval key unreadable', detail: clean(k.reason), cite: cite([], 'absence') }
          : { state: k.state, headline: 'Approval key NOT trusted', detail: `${clean(k.reason)}. Approvals cannot be verified.`, cite: cite([], 'absence') };
  return { boundary, gate4: GATE4_SENTENCE, alpha: ALPHA_SENTENCE, plan, key, requirements: requirementsBanner(status, lastApprovalSeq) };
}

const REQ_LIMIT = 'It records that the owner approved the requirement text and which slices declare them; it does not prove the checks test the requirement.';

/** The ledger's banner item, from the status model's own view (so the page and `status` agree). Never invents an event: only an approval the log holds is cited. */
function requirementsBanner(status: StatusModel, lastApprovalSeq: number | undefined): FloorModel['banner']['requirements'] {
  const r = status.requirements;
  if (r === undefined) {
    return { state: 'not_used', headline: 'Requirements ledger not used', detail: 'This project map does not opt in to a requirements ledger, so no requirement is tracked, covered or approved.', cite: cite([], 'map') };
  }
  const path = clean(r.path);
  switch (r.state) {
    case 'approved': {
      const n = r.counts;
      return {
        state: 'approved', headline: `Requirements approved by ${clean(r.approver ?? 'unknown')}`,
        detail: `Signed by ${clean(r.approver ?? 'unknown')} for ledger ${r.digest ?? '-'}: ${n ? `${n.requirements} requirement${n.requirements === 1 ? '' : 's'}, ${n.covered} covered, ${n.proved} proved. ` : ''}${REQ_LIMIT}`,
        cite: cite([seqOfSource(r.source)]),
      };
    }
    case 'stale':
      return { state: 'stale', headline: 'Requirements approval is STALE', detail: `${path} changed since it was approved, so the approval no longer counts. Review it and approve it again.`, cite: lastApprovalSeq === undefined ? cite([], 'absence') : cite([lastApprovalSeq]) };
    case 'not_approved':
      return { state: 'not_approved', headline: 'Requirements NOT APPROVED', detail: `${path} has no signed approval, so no maker may start until the owner approves it.`, cite: cite([], 'absence') };
    case 'forged':
      return { state: 'forged', headline: 'Requirements approval did not verify', detail: `${clean(r.line)} The record was ignored, so nothing is approved.`, cite: cite([], 'absence') };
    case 'problems':
      return { state: 'problems', headline: 'Requirements ledger has problems', detail: `${path} must pass the requirements check before it can be approved.`, cite: cite([], 'absence') };
    case 'unreadable':
      return { state: 'unreadable', headline: 'Requirements file cannot be used', detail: `${path} is missing, unreadable or invalid, so nothing is approved.`, cite: cite([], 'absence') };
    case 'not_checked':
      return { state: 'not_checked', headline: 'Requirements not checked', detail: 'This view was not given the requirements evidence, so it says nothing about approval.', cite: cite([], 'absence') };
  }
}

function whyFor(status: StatusModel, slices: readonly FloorSlice[]): string {
  if (status.blocked[0]) return 'An outside effect has no confirmed result, so nothing else may run until it is reconciled.';
  if (status.waiting[0]) return 'The factory is paused on something only a person can decide.';
  if (status.outcome.approval.state !== 'approved' && status.next.action.includes('plan approve')) return 'A Product plan needs a signed approval before any maker may run.';
  const cur = slices.find((s) => s.id === status.slices.current?.id);
  if (cur) return `Slice ${cur.id} stands at ${STATION_INFO.find((s) => s.id === cur.station)?.label ?? 'an unplaced lane'}: ${cur.word.toLowerCase()}.`;
  return 'Nothing is in progress; this is the first slice whose dependencies are ready.';
}

export function buildFloorModel(inputs: FloorInputs): FloorModel {
  const events = [...inputs.events].sort((a, b) => a.seq - b.seq);
  const { policy, map } = inputs;
  const ledger = readApprovalLedger(events, inputs.signatureCheck);
  const planApproved = map !== null && planApprovalState(map, ledger.planApprovals).approved;
  const moot = mootExportWaits(events);
  const status = projectStatus({
    map, policy, events: moot.size === 0 ? events : events.filter((e) => !moot.has(e.seq)), now: inputs.now, ...(inputs.sourceTimes ? { sourceTimes: inputs.sourceTimes } : {}),
    ...(inputs.signatureCheck ? { signatureCheck: inputs.signatureCheck } : {}), ...(inputs.boundary ? { boundary: inputs.boundary } : {}),
    ...(inputs.requirements ? { requirements: inputs.requirements } : {}), ...(inputs.judgeSuites ? { judgeSuites: inputs.judgeSuites } : {}),
  });
  const lastApproval = map ? ledger.requirementsApprovals.filter((r) => r.projectId === map.projectId).at(-1) : undefined;
  const requirements = status.requirements === undefined ? { used: false, approved: false, state: 'not_used' } : { used: true, approved: status.requirements.state === 'approved', state: status.requirements.state };
  const ctx: SliceContext = { inputs, events, map, policy, planApproved, requirements };

  // Slices: those with a run first (their own log decides), then the rest against the done set, then ids the log names but the map does not.
  const taken = new Set<string>();
  const mapSlices: Slice[] = map?.slices ?? [];
  const admittedIds = new Set(events.filter((e) => e.type === 'slice.admitted' && e.sliceId !== undefined).map((e) => e.sliceId!));
  const cards = new Map<string, FloorSlice>();
  for (const s of mapSlices) if (admittedIds.has(s.id)) cards.set(s.id, admittedSlice(ctx, s, s.id, domIdFor(s.id, taken)));
  const done = new Set([...cards].filter(([, c]) => DONE.includes(c.state)).map(([id]) => id));
  for (const s of mapSlices) if (!cards.has(s.id)) cards.set(s.id, unstartedSlice(ctx, s, domIdFor(s.id, taken), done));
  const inMap = new Set(mapSlices.map((s) => s.id));
  for (const id of [...admittedIds].filter((x) => !inMap.has(x)).sort()) cards.set(id, admittedSlice(ctx, null, id, domIdFor(id, taken)));
  const slices = [...cards.values()];

  const lanes: Record<string, string[]> = Object.fromEntries([...STATIONS, UNPLACED].map((s) => [s, [] as string[]]));
  for (const s of slices) lanes[s.station]!.push(s.id);
  const unplaced = slices.filter((s) => s.station === UNPLACED).map((s) => ({ id: s.id, reason: s.unplacedReason ?? 'unknown state' }));

  // The one next action: the status model's, sentence and command both.
  const everyDone = slices.length > 0 && slices.every((s) => DONE.includes(s.state)) && status.waiting.length === 0 && status.blocked.length === 0;
  const running = inputs.runActive === true && status.next.owner === 'controller';
  const nextSource = seqOfSource(status.next.source);
  const idle = everyDone || running;
  const next: FloorModel['next'] = idle
    ? {
      idle: true, owner: clean(status.next.owner), command: null,
      sentence: everyDone
        ? 'Nothing needs you right now. Every slice is ready for owner review (or exported). Accepting, merging and deploying are human actions outside arcFactory.'
        : `Nothing needs you right now. A run is in progress${status.slices.current ? ` on slice ${clean(status.slices.current.id)}` : ''} and holds the writer lock.`,
      why: everyDone ? 'Every slice in the map has reached owner review.' : whyFor(status, slices), cite: cite([nextSource], nextSource === undefined ? 'map' : undefined),
    }
    : {
      idle: false, owner: clean(status.next.owner), sentence: clean(status.next.action), command: commandIn(status.next.action) ?? approveCommandFor(events, nextSource),
      why: whyFor(status, slices), cite: cite([nextSource], nextSource === undefined ? 'map' : undefined),
    };

  // Evidence before opinion: the Log lists exactly the events that something on the page cites.
  const banner = bannerOf(inputs, status, events, lastApproval?.seq);
  const cited = new Set<number>([
    ...slices.flatMap((s) => s.cites), ...next.cite.seqs, ...banner.boundary.cite.seqs, ...banner.plan.cite.seqs, ...banner.key.cite.seqs, ...banner.requirements.cite.seqs,
  ]);
  const bySeq = new Map(events.map((e) => [e.seq, e] as const));
  const log = [...cited].sort((a, b) => a - b).flatMap((seq) => {
    const e = bySeq.get(seq);
    return e ? [{ seq, type: e.type, ts: e.ts, sliceId: e.sliceId === undefined ? null : clean(e.sliceId), attempt: e.attempt ?? null, runId: clean(e.runId) }] : [];
  });

  const last = events.at(-1);
  return {
    schema: 'arcfactory.floor/1', projectId: clean(policy.projectId), outcome: status.outcome.text, generatedAt: inputs.now,
    events: { count: events.length, lastSeq: last?.seq ?? null, lastAt: last?.ts ?? null, digest: digestOf(events) },
    simulated: { on: inputs.simulated === true, text: SIMULATED_SENTENCE },
    banner, next, stations: STATION_INFO, slices, lanes, unplaced, log,
    warnings: [...(inputs.mapProblem ? [`${MAP_FILE} could not be used: ${inputs.mapProblem}`] : []), ...status.warnings].map((w) => clean(w)).slice(0, 20),
  };
}

