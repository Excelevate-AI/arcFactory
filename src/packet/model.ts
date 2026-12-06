import { redactInto } from './redact.ts';
import type { RedactTally } from './redact.ts';
import type { BuildPacketInput, PacketJson } from './types.ts';

export const READY_LINE = 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)';
export const NOT_READY_LINE = 'NOT READY';

export interface Model { json: PacketJson; redactions: RedactTally }

/** Build the single validated model both renderings come from. Every string is redacted once, here. */
export function buildModel(input: BuildPacketInput): Model {
  const { map, slice, candidate } = input;
  const ready = input.readiness.state === 'ready_for_owner_review';
  const observed = input.receipts.map((r) => r.startedAt).sort();
  const checked = input.sources.map((s) => s.checkedAt).sort();
  const raw: PacketJson = {
    schema: 'arcfactory.proof-packet/1',
    status: ready ? 'ready_for_owner_review' : 'not_ready',
    statusLine: ready ? READY_LINE : NOT_READY_LINE,
    reasons: [...input.readiness.reasons],
    simulated: input.simulated === true,
    projectId: map.projectId,
    planRevision: map.revision,
    outcome: map.outcome,
    slice: { id: slice.id, title: slice.title, goal: slice.goal },
    candidate: {
      attempt: candidate.attempt, base: candidate.base, head: candidate.head,
      changedPaths: [...candidate.changedPaths], capturedAt: candidate.capturedAt,
    },
    generatedAt: input.generatedAt,
    checksObservedAt: observed.length ? observed[observed.length - 1]! : null,
    sourcesCheckedAt: checked.length ? checked[checked.length - 1]! : null,
  };
  const tally: RedactTally = new Map();
  const json = redactDeep(raw, tally, input.redaction ?? {}) as PacketJson;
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
