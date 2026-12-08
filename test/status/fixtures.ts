import { digestOf } from '../../src/domain/digest.ts';
import { approvalRecordFor } from '../../src/plan/index.ts';
import type { CheckDefinition, EventType, ProjectMap, ProjectPolicy, RunEvent } from '../../src/domain/types.ts';

export const BASE = '1111111' + '0'.repeat(33);
export const HEAD_A = 'abcdef1' + '2'.repeat(33);
export const HEAD_B = 'fedcba9' + '3'.repeat(33);
export const NOW = '2026-12-06T11:00:00.000Z';
export const MAP_PATH = 'docs/arcfactory/map.json';

export const unitCheck: CheckDefinition = { id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true };
export const lintCheck: CheckDefinition = { id: 'lint', kind: 'lint', command: 'node', args: ['lint.js'], timeoutMs: 60000, required: true };
export const slowCheck: CheckDefinition = { id: 'e2e', kind: 'custom', command: 'node', args: ['e2e.js'], timeoutMs: 60000, required: false };

export const policy: ProjectPolicy = {
  projectId: 'proj-alpha', arcstackVersion: '1.2.3', checks: [unitCheck, lintCheck, slowCheck],
  maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000,
  allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [],
};

const slice = (id: string, title: string, dependsOn: string[], over: object = {}) => ({
  id, title, goal: `${title} goal`, dependsOn, acceptanceIds: ['AC-1'], allowedPaths: ['src/'], allowedData: [],
  checkIds: ['unit', 'lint'], owner: 'richard', ...over,
});

export const map: ProjectMap = {
  projectId: 'proj-alpha', revision: 2, job: 'build', size: 'product',
  outcome: 'Teams can read citations for documents they are permitted to see',
  constraints: [], trustBoundaries: [],
  acceptance: [{ id: 'AC-1', text: 'A permitted user receives the excerpt', checkIds: ['unit', 'lint'] }],
  slices: [
    slice('S1', 'Identity boundary', []),
    slice('S2', 'Citation endpoint', ['S1']),
    slice('S3', 'Answer UI', ['S1']),
    slice('S4', 'Release notes', ['S2']),
  ],
  approval: { approvalId: 'ap-1', approver: 'richard', planRevision: 2, at: '2026-12-01T09:00:00.000Z' },
};

/** Data of the `plan.approved` event `plan approve` writes for `m` (N12: the signed record, not the block in the file, approves). Unsigned here: status tests read events without a key. */
export const planApprovedData = (m: ProjectMap = map): Record<string, unknown> => ({ ...approvalRecordFor(m, m.approval!) });

/** The same events with the seeded signed plan approval (seq 0) replaced by one for `m`, or removed when `m` is null (no approval on file). */
export function approving(events: readonly RunEvent[], m: ProjectMap | null): RunEvent[] {
  const rest = events.filter((e) => !(e.seq === 0 && e.type === 'plan.approved'));
  return m === null ? rest : [{ seq: 0, ts: new Date(Date.UTC(2026, 11, 6, 9, 59)).toISOString(), type: 'plan.approved', runId: `plan-r${m.revision}`, data: planApprovedData({ ...m, approval: m.approval ?? map.approval }) }, ...rest];
}

/**
 * Builds a gap-free event log. Every event is a literal record; timestamps advance a minute each.
 * It starts with the signed approval record of `map` at seq 0 (before every pushed event, so no seq or source text shifts): the plan
 * gate reads the record, not the block in the map (N12), and these tests are about everything but that gate.
 */
export function log() {
  const events: RunEvent[] = [{ seq: 0, ts: new Date(Date.UTC(2026, 11, 6, 9, 59)).toISOString(), type: 'plan.approved', runId: 'plan-r2', data: planApprovedData() }];
  const push = (type: EventType, data: Record<string, unknown> = {}, extra: Partial<RunEvent> = {}): RunEvent => {
    const seq = events.length;
    const ts = new Date(Date.UTC(2026, 11, 6, 10, seq)).toISOString();
    const e: RunEvent = { seq, ts, type, runId: 'run-1', data, ...extra };
    events.push(e);
    return e;
  };
  return { events, push };
}

export function receiptData(def: CheckDefinition, head: string, state: 'pass' | 'fail' | 'blocked', startedAt: string, over: object = {}) {
  return {
    id: `r-${def.id}-${head.slice(0, 7)}-${state}`, checkId: def.id, definitionDigest: digestOf(def), candidateHead: head, state,
    exitCode: state === 'pass' ? 0 : 1, durationMs: 100, startedAt, outputDigest: 'd'.repeat(64), outputExcerpt: '',
    environment: { platform: 'linux', node: 'v22', cwd: '/w' }, ...over,
  };
}

/**
 * The returning owner's log: S1 is ready for owner review, S2 is in progress on attempt 1 with unit passing and
 * lint failing, one decision and one approval are waiting.
 */
export function returningOwner(): RunEvent[] {
  const { events, push } = log();
  push('run.started');
  push('plan.approved', { revision: 2, approver: 'richard' });
  push('slice.admitted', {}, { sliceId: 'S1' });
  push('candidate.captured', { base: BASE, head: HEAD_B, changedPaths: ['src/id.ts'] }, { sliceId: 'S1', attempt: 1 });
  push('slice.label', { label: 'ready_for_owner_review' }, { sliceId: 'S1' });
  push('slice.admitted', {}, { sliceId: 'S2' });
  push('candidate.captured', { base: BASE, head: HEAD_A, changedPaths: ['src/cite.ts'] }, { sliceId: 'S2', attempt: 1 });
  push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:08:00.000Z'), { sliceId: 'S2', attempt: 1 });
  push('check.receipt', receiptData(lintCheck, HEAD_A, 'fail', '2026-12-06T10:09:00.000Z', { cause: 'exit_nonzero' }), { sliceId: 'S2', attempt: 1 });
  push('decision.queued', { id: 'd-1', question: 'Which tenant header names the team?', owner: 'richard' }, { sliceId: 'S2' });
  push('approval.waiting', { id: 'a-1', action: 'export_packet', target: 'docs/proof', owner: 'richard' }, { sliceId: 'S2' });
  return events;
}
