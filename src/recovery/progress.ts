import type { Candidate, CheckReceipt, CheckerFinding, CheckerResult, RunEvent, Sha } from '../domain/types.ts';
import type { PendingEffect } from '../store/index.ts';
import { fingerprintFinding } from '../readiness/index.ts';

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Where a dead run got to, read only from its own events (never from the model's memory or chat). */
export interface Progress {
  runId: string;
  sliceId: string;
  startedAt: string;
  frozen: { base: Sha; digest: string; branch: string | null; remoteRefs: Record<string, string> | null } | null;
  /** The attempt to continue: the highest one that has begun, or the next one when its repair was already requested. */
  attempt: number;
  /** Maker contexts of the attempts before this one. */
  makerContextIds: string[];
  /** The maker already returned ok for this attempt. */
  maker: { contextId: string; reportedHead: Sha } | null;
  /** The newest captured candidate of this attempt that was not invalidated. */
  candidate: Candidate | null;
  receipts: CheckReceipt[];
  /** What this attempt's maker must be told about the previous attempt's failure; null on a first attempt. */
  repair: Record<string, unknown> | null;
  sightings: string[];
  checkerResult: CheckerResult | null;
}

export function deriveProgress(runEvents: readonly RunEvent[]): Progress {
  const started = runEvents.find((e) => e.type === 'run.started')!;
  const frozenEvent = runEvents.find((e) => e.type === 'slice.frozen');
  const base = text(frozenEvent?.data['base']);
  const digest = text(frozenEvent?.data['digest']);
  let attempt = 0;
  for (const e of runEvents) {
    if (e.attempt !== undefined) attempt = Math.max(attempt, e.attempt);
    if (e.type === 'effect.intended') {
      const n = (e.data['data'] as { attempt?: unknown } | undefined)?.attempt;
      if (typeof n === 'number') attempt = Math.max(attempt, n);
    }
  }
  if (attempt === 0) attempt = 1;
  else if (runEvents.some((e) => e.type === 'repair.requested' && e.attempt === attempt)) attempt += 1;
  const makerResults = runEvents.filter((e) => e.type === 'role.result' && e.data['role'] === 'maker' && e.data['ok'] === true);
  const earlier = makerResults.filter((e) => (e.attempt ?? 0) < attempt).map((e) => String(e.data['contextId']));
  const mine = makerResults.filter((e) => e.attempt === attempt).at(-1);
  const reportedHead = text(mine?.data['candidateHead']);
  const contextId = text(mine?.data['contextId']);
  const captured = runEvents.filter((e) => e.type === 'candidate.captured' && e.attempt === attempt).at(-1);
  const capturedHead = text(captured?.data['head']);
  const invalidated = captured !== undefined && runEvents.some((e) => e.type === 'candidate.invalidated' && e.seq > captured.seq && e.data['head'] === capturedHead);
  const candidate: Candidate | null = captured && capturedHead && !invalidated
    ? {
      sliceId: captured.sliceId ?? '', attempt, base: String(captured.data['base']), head: capturedHead,
      changedPaths: Array.isArray(captured.data['changedPaths']) ? (captured.data['changedPaths'] as string[]) : [], capturedAt: captured.ts,
    }
    : null;
  const checkerEvent = runEvents.filter((e) => e.type === 'checker.result' && e.data['rejected'] !== true).at(-1);
  const verdict = text(checkerEvent?.data['verdict']);
  const checkerResult = checkerEvent && (verdict === 'pass' || verdict === 'fail' || verdict === 'blocked')
    ? (checkerEvent.data as unknown as CheckerResult) : null;
  const repairs = runEvents.filter((e) => e.type === 'repair.requested');
  const sent = repairs.flatMap((e) => (Array.isArray(e.data['findings']) ? (e.data['findings'] as CheckerFinding[]) : []));
  const lastRepair = repairs.filter((e) => e.attempt === attempt - 1).at(-1);
  const previousHead = text(lastRepair?.data['previousHead']);
  const receipts = runEvents.filter((e) => e.type === 'check.receipt').map((e) => e.data as unknown as CheckReceipt);
  const repair = lastRepair && previousHead
    ? {
      previousAttempt: attempt - 1, previousHead, findings: lastRepair.data['findings'],
      previousReceipts: receipts.filter((r) => r.candidateHead === previousHead).map((r) => ({ checkId: r.checkId, state: r.state, cause: r.cause ?? null, outputExcerpt: r.outputExcerpt })),
    }
    : null;
  return {
    repair, sightings: sent.map(fingerprintFinding),
    candidate, checkerResult,
    receipts,
    makerContextIds: earlier,
    maker: contextId && reportedHead ? { contextId, reportedHead } : null,
    runId: started.runId, sliceId: started.sliceId ?? '', startedAt: started.ts,
    frozen: base && digest ? { base, digest, branch: text(frozenEvent?.data['branch']), remoteRefs: remoteRefsOf(frozenEvent?.data['remoteRefs']) } : null, attempt,
  };
}

/** Effects of this run that were intended but never confirmed, in intent order (the store's fold, kept read-only here). */
export function pendingEffectsOf(runEvents: readonly RunEvent[]): PendingEffect[] {
  const byKey = new Map<string, { intent: RunEvent; confirmed: boolean; unknown: boolean }>();
  for (const e of runEvents) {
    const key = e.idempotencyKey;
    if (!key) continue;
    if (e.type === 'effect.intended' && !byKey.has(key)) byKey.set(key, { intent: e, confirmed: false, unknown: false });
    else if (e.type === 'effect.confirmed') { const s = byKey.get(key); if (s) s.confirmed = true; }
    else if (e.type === 'effect.unknown') { const s = byKey.get(key); if (s) s.unknown = true; }
  }
  const out: PendingEffect[] = [];
  for (const [key, s] of byKey) {
    if (s.confirmed) continue;
    const d = s.intent.data as { kind?: unknown; target?: unknown };
    out.push({
      idempotencyKey: key, runId: s.intent.runId, ...(s.intent.sliceId !== undefined ? { sliceId: s.intent.sliceId } : {}),
      kind: String(d.kind), target: String(d.target), intent: s.intent, unknown: s.unknown,
    });
  }
  return out;
}

function remoteRefsOf(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, sha]) => typeof sha === 'string')) as Record<string, string>;
}
