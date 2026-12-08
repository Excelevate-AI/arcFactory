import type { RunEvent } from '../domain/types.ts';
import { isNonHumanApprover } from '../policy/index.ts';
import { projectStatus } from '../status/index.ts';
import type { CheckView, StatusModel } from '../status/index.ts';
import type { ReleaseSheet, ReleaseSheetInput } from './types.ts';

const WHY: Record<CheckView, string> = {
  planned: 'planned (no receipt on this candidate)', stale: 'stale (its receipt is for an earlier candidate)', blocked: 'blocked',
  unavailable: 'unavailable (its receipt is gone)', fail: 'failing', not_applicable: 'not applicable', pass: 'passing',
};

export const NO_AUTHORITY = 'RELEASE AUTHORITY NOT NAMED: nobody can authorize release from this record.';

export const STATEMENTS: readonly string[] = [
  'Plan approval does NOT authorize merge or production exposure.',
  'ready_for_owner_review does NOT authorize merge or production exposure.',
  'arcFactory performs neither a merge nor a deploy; both stay human actions.',
];

/** The staged packet for exactly this candidate, from the newest packet.generated event that names its head. */
function packetDirFor(events: readonly RunEvent[], head: string | null): string | null {
  if (head === null) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'packet.generated' && e.data['head'] === head && typeof e.data['dir'] === 'string') return e.data['dir'];
  }
  return null;
}

/** Every check or acceptance that is not shown to have passed on this exact candidate. */
function uncheckedGaps(input: ReleaseSheetInput, status: StatusModel): string[] {
  const gaps: string[] = [];
  for (const k of status.checks) if (k.state !== 'pass') gaps.push(`check ${k.id} is ${WHY[k.state]}${k.cause ? ` (${k.cause})` : ''}`);
  const slice = input.map?.slices.find((x) => x.id === status.slices.current?.id);
  if (!input.map || !slice) return gaps;
  for (const a of input.map.acceptance.filter((x) => slice.acceptanceIds.includes(x.id))) {
    if (a.checkIds.length === 0) gaps.push(`acceptance ${a.id}: no check observes it`);
    for (const id of a.checkIds) {
      const seen = status.checks.find((k) => k.id === id);
      if (seen) { if (seen.state !== 'pass') gaps.push(`acceptance ${a.id}: check ${id} is ${WHY[seen.state]}`); }
      else if (input.policy.checks.some((d) => d.id === id)) gaps.push(`acceptance ${a.id}: check ${id} is not a required check, so nothing observed it`);
      else gaps.push(`acceptance ${a.id}: check ${id} is not configured`);
    }
  }
  return gaps;
}

function lastAdmitted(events: readonly RunEvent[]): string | null {
  let best: RunEvent | undefined;
  for (const e of events) if (e.type === 'slice.admitted' && e.sliceId !== undefined && (!best || e.seq > best.seq)) best = e;
  return best?.sliceId ?? null;
}

function runOf(events: readonly RunEvent[], sliceId: string | null): string | null {
  let best: RunEvent | undefined;
  for (const e of events) if (e.type === 'slice.admitted' && e.sliceId === sliceId && (!best || e.seq > best.seq)) best = e;
  return best?.runId ?? null;
}

export function buildReleaseSheet(input: ReleaseSheetInput): ReleaseSheet {
  const wanted = input.sliceId ?? lastAdmitted(input.events);
  // One slice at a time: its own events plus the run-level ones that name no slice. Another slice's label or candidate never leaks in.
  const events = wanted === null ? input.events : input.events.filter((e) => e.sliceId === undefined || e.sliceId === wanted);
  const status = projectStatus({
    map: input.map, policy: input.policy, events, now: input.now,
    ...(input.sourceTimes ? { sourceTimes: input.sourceTimes } : {}),
    ...(input.signatureCheck ? { signatureCheck: input.signatureCheck } : {}),
  });
  const c = status.candidate;
  const reasons: string[] = [];
  if (!input.map) reasons.push('there is no project map (docs/arcfactory/map.json)');
  else if (wanted !== null && !input.map.slices.some((s) => s.id === wanted)) reasons.push(`slice ${wanted} is not in the project map`);
  if (wanted === null) reasons.push('no slice has been run');
  else if (!events.some((e) => e.type === 'slice.admitted' && e.sliceId === wanted)) reasons.push(`slice ${wanted} has no run`);
  if (input.map && input.map.size === 'product' && status.outcome.approval.state !== 'approved') {
    reasons.push(`plan revision ${input.map.revision} is not approved${status.outcome.approval.approvedRevision !== null ? ` (the approval is for revision ${status.outcome.approval.approvedRevision})` : ''}`);
  }
  if (status.ready.claim !== 'ready_for_owner_review') {
    reasons.push(status.ready.claim === 'withdrawn' ? 'the ready claim is withdrawn' : 'the slice is not ready_for_owner_review', ...status.ready.reasons);
  }
  const presentable = reasons.length === 0;
  const authority = input.policy.releaseAuthority;
  const named = authority !== undefined && authority.trim() !== '' && !isNonHumanApprover(authority);
  return {
    schema: 'arcfactory.release/1',
    projectId: input.policy.projectId,
    sliceId: wanted,
    runId: runOf(events, wanted),
    presentable,
    reasons,
    candidate: presentable ? { base: c.base!, head: c.head!, planRevision: status.outcome.planRevision, planApprover: status.outcome.approval.approver } : null,
    checks: status.checks.map((k) => ({ id: k.id, state: k.state, observedAt: k.observedAt })),
    gaps: uncheckedGaps(input, status),
    recovery: {
      baseSha: c.base, candidateHead: c.head,
      privateRef: (input.privateRefs ?? []).find((r) => r.sha === c.head)?.ref ?? null,
      packetDir: packetDirFor(events, c.head),
    },
    authority: named ? { named: true, name: authority!.trim() } : { named: false, name: null },
    statements: [...STATEMENTS],
  };
}
