// A fabricated run log for the stats tests: events as the controller writes them, with seq and ts assigned in order.
import type { RunEvent } from '../../src/domain/types.ts';

export const T0 = Date.parse('2026-12-01T09:00:00.000Z');

export class LogBuilder {
  readonly events: RunEvent[] = [];
  private minute = 0;
  add(type: string, runId: string, data: Record<string, unknown> = {}, sliceId?: string, extra: Partial<RunEvent> = {}): this {
    this.events.push({ seq: this.events.length + 1, ts: new Date(T0 + this.minute++ * 60_000).toISOString(), type: type as RunEvent['type'], runId, ...(sliceId ? { sliceId } : {}), data, ...extra });
    return this;
  }
  /** One controller run on one slice. */
  run(sliceId: string, o: {
    id?: string; repairs?: number; label?: 'ready_for_owner_review' | 'blocked'; stop?: string | null; findings?: Array<'blocker' | 'major' | 'minor'>;
    receipts?: Array<'pass' | 'fail' | 'blocked'>; verdicts?: Array<'pass' | 'fail' | 'blocked'>; grants?: number; refusals?: number; resumes?: number; finish?: boolean;
    packs?: number[];
  } = {}): this {
    const id = o.id ?? `run-${sliceId}`;
    const label = o.label ?? 'ready_for_owner_review';
    this.add('run.started', id, { mode: 'guided' }, sliceId);
    for (const bytes of o.packs ?? []) this.add('pack.built', id, { role: 'maker', sliceId, attempt: 1, budget: 16384, bytes, digest: 'd', binding: 100, optionalIncluded: 0, omitted: bytes > 9000 ? ['neighbourhood'] : [] }, sliceId);
    for (const state of o.receipts ?? ['pass']) this.add('check.receipt', id, { id: `r-${this.events.length}`, checkId: 'unit', state }, sliceId);
    for (let i = 0; i < (o.repairs ?? 0); i++) this.add('repair.requested', id, { findings: [], previousHead: 'h' }, sliceId, { attempt: i + 1 });
    const verdicts = o.verdicts ?? ['pass'];
    verdicts.forEach((verdict, i) => this.add('checker.result', id, { verdict, candidateHead: 'h', findings: i === 0 ? (o.findings ?? []).map((severity, n) => ({ id: `F${n}`, severity, summary: 's', assertion: 'a', reproduction: 'r' })) : [] }, sliceId));
    for (let i = 0; i < (o.resumes ?? 0); i++) this.add('note', id, { kind: 'run.resumed' }, sliceId);
    for (let i = 0; i < (o.grants ?? 0); i++) { this.add('approval.waiting', id, { id: `w-${sliceId}-${i}`, action: 'export_packet', target: 't' }, sliceId); this.add('approval.granted', id, { id: `w-${sliceId}-${i}`, approvalId: 'a' }, sliceId); }
    for (let i = 0; i < (o.refusals ?? 0); i++) this.add('approval.refused', id, { id: `x-${sliceId}-${i}`, reason: 'policy' }, sliceId);
    this.add('slice.label', id, { label, reason: 'x' }, sliceId);
    if (o.finish !== false) this.add('run.finished', id, { label, stopReason: o.stop === undefined ? null : o.stop, attempts: (o.repairs ?? 0) + 1 }, sliceId);
    return this;
  }
  text(): string { return `${this.events.map((e) => JSON.stringify(e)).join('\n')}\n`; }
}

/** Words a report of counts must never use: they claim a comparison the report cannot make. */
export const FORBIDDEN = /\b(faster|cheaper|better|quicker|savings?|saved|roi|productivity|speed-?ups?)\b/i;
