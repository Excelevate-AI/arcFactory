import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { RunEvent } from '../domain/types.ts';

export interface IntendInput {
  runId: string;
  sliceId?: string;
  kind: string;
  target: string;
  idempotencyKey: string;
  data?: Record<string, unknown>;
}

export type IntendOutcome =
  | { alreadyConfirmed: true; confirmation: RunEvent }
  | { alreadyConfirmed: false; intent: RunEvent; /** true when this key was already intended earlier (crash/resume): reconcile, do not repeat blindly. */ resumed: boolean };

export interface PendingEffect {
  idempotencyKey: string;
  runId: string;
  sliceId?: string;
  kind: string;
  target: string;
  intent: RunEvent;
  /** true when the effect was marked unknown (outcome not observed) rather than merely intended. */
  unknown: boolean;
}

export interface EffectState {
  intent: RunEvent;
  confirmation?: RunEvent;
  unknown?: RunEvent;
}

/** Fold effect.* events into one state per idempotency key (insertion order = intent order). */
export function foldEffects(events: readonly RunEvent[]): Map<string, EffectState> {
  const byKey = new Map<string, EffectState>();
  for (const e of events) {
    const key = e.idempotencyKey;
    if (!key) continue;
    if (e.type === 'effect.intended') {
      if (!byKey.has(key)) byKey.set(key, { intent: e });
    } else if (e.type === 'effect.confirmed') {
      const s = byKey.get(key);
      if (s && !s.confirmation) s.confirmation = e;
    } else if (e.type === 'effect.unknown') {
      const s = byKey.get(key);
      if (s) s.unknown = e;
    }
  }
  return byKey;
}

export function pendingOf(states: Map<string, EffectState>): PendingEffect[] {
  const out: PendingEffect[] = [];
  for (const [key, s] of states) {
    if (s.confirmation) continue;
    const d = s.intent.data as { kind?: string; target?: string };
    out.push({
      idempotencyKey: key, runId: s.intent.runId,
      ...(s.intent.sliceId !== undefined ? { sliceId: s.intent.sliceId } : {}),
      kind: String(d.kind), target: String(d.target), intent: s.intent, unknown: s.unknown !== undefined,
    });
  }
  return out;
}

export function checkIntend(input: IntendInput, existing: EffectState | undefined): Result<null> {
  if (!input.idempotencyKey) return fail('intend: idempotencyKey is required');
  if (!input.runId) return fail('intend: runId is required');
  if (existing) {
    const d = existing.intent.data as { kind: string; target: string };
    if (d.kind !== input.kind || d.target !== input.target) {
      return fail(`idempotency key ${input.idempotencyKey} already names a different effect (${d.kind} ${d.target}); keys must be unique per effect`);
    }
  }
  return ok(null);
}
