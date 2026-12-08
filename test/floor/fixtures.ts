// A hand-built log that puts one slice in every state the floor knows. Literal events, a minute apart; nothing runs.
import type { CheckDefinition, EventType, ProjectMap, ProjectPolicy, RunEvent } from '../../src/domain/types.ts';
import { BASE, NOW, receiptData, lintCheck, unitCheck } from '../status/fixtures.ts';

export { NOW };
export const head = (n: number): string => `${n.toString(16).padStart(7, '0')}${'a'.repeat(33)}`;

export const policy: ProjectPolicy = {
  projectId: 'floor-demo', arcstackVersion: '1.2.3', checks: [unitCheck, lintCheck], maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000,
  allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [], repositoryClass: 'internal',
};

export const SLICE_IDS = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12', 'S13', 'S14', 'S15', 'S16', 'S17'] as const;
const titles: Record<string, string> = {
  S1: 'Identity boundary', S2: 'Citation endpoint', S3: 'Session tokens', S4: 'Tenant header', S5: 'Answer cache', S6: 'Search scoping', S7: 'Export format',
  S8: 'Audit trail', S9: 'Rate limits', S10: 'Admin page', S11: 'Retry policy', S12: 'Docs build', S13: 'Release notes', S14: 'Final polish', S15: 'Onboarding copy', S16: 'Report timing', S17: 'Cleanup job',
};

const mk = (id: string, dependsOn: string[], over: object = {}) => ({
  id, title: titles[id]!, goal: `${titles[id]} goal`, dependsOn, acceptanceIds: ['AC-1'], allowedPaths: id === 'S3' ? ['src/auth/'] : ['src/'], allowedData: [],
  checkIds: ['unit', 'lint'], owner: 'richard', ...over,
});

export function fullMap(): ProjectMap {
  return {
    projectId: 'floor-demo', revision: 3, job: 'build', size: 'feature', outcome: 'Teams can read citations for documents they are permitted to see',
    constraints: [], trustBoundaries: [], acceptance: [{ id: 'AC-1', text: 'A permitted user receives the excerpt', checkIds: ['unit', 'lint'] }],
    slices: [
      mk('S1', []), mk('S2', ['S1']), mk('S3', []), mk('S4', []), mk('S5', []), mk('S6', []), mk('S7', []), mk('S8', []), mk('S9', []), mk('S10', []),
      mk('S11', []), mk('S12', []), mk('S13', []), mk('S14', ['S13']), mk('S15', ['S1']), mk('S16', []), mk('S17', []),
    ],
    approval: null,
  };
}

/** The states each slice of `fullMap` should land in. */
export const EXPECTED: Record<string, { state: string; station: string }> = {
  S1: { state: 'packet_exported', station: 'packet' }, S2: { state: 'ready_for_owner_review', station: 'owner_review' },
  S3: { state: 'gate_open', station: 'owner_review' }, S4: { state: 'waiting', station: 'owner_review' },
  S5: { state: 'failed', station: 'checks' }, S6: { state: 'repairing', station: 'repair' }, S7: { state: 'repair_cap', station: 'repair' },
  S8: { state: 'refused', station: 'ready' }, S9: { state: 'cancelled', station: 'checks' }, S10: { state: 'making', station: 'maker' },
  S11: { state: 'checking', station: 'checks' }, S12: { state: 'reviewing', station: 'checker' }, S13: { state: 'stale', station: 'checks' },
  S14: { state: 'not_started', station: 'map' }, S15: { state: 'ready', station: 'ready' }, S16: { state: 'timed_out', station: 'checks' }, S17: { state: 'blocked', station: 'maker' },
};

export function everyStateLog(): RunEvent[] {
  const events: RunEvent[] = [];
  const push = (type: EventType, data: Record<string, unknown>, extra: Partial<RunEvent> & { runId: string }): RunEvent => {
    const seq = events.length + 1;
    const e: RunEvent = { seq, ts: new Date(Date.UTC(2026, 11, 6, 9, 0, seq)).toISOString(), type, data, ...extra };
    events.push(e);
    return e;
  };
  const rid = (id: string) => `run-${id}`;
  const open = (id: string, extra: Record<string, unknown> = {}) => {
    push('run.started', { mode: 'guided' }, { runId: rid(id), sliceId: id });
    push('slice.admitted', { owner: 'richard', planRevision: 3, size: 'feature', requiredGates: id === 'S3' ? ['security_review'] : [], mode: 'guided', ...extra }, { runId: rid(id), sliceId: id });
  };
  const capture = (id: string, h: string, attempt = 1) => push('candidate.captured', { base: BASE, head: h, changedPaths: ['src/a.ts'] }, { runId: rid(id), sliceId: id, attempt });
  const receipt = (id: string, def: CheckDefinition, h: string, state: 'pass' | 'fail' | 'blocked', attempt = 1) =>
    push('check.receipt', receiptData(def, h, state, new Date(Date.UTC(2026, 11, 6, 9, 30, events.length)).toISOString(), state === 'fail' ? { cause: 'exit_nonzero' } : {}), { runId: rid(id), sliceId: id, attempt });
  const checker = (id: string, h: string, verdict: 'pass' | 'fail', attempt = 1, findings: object[] = []) =>
    push('checker.result', { verdict, candidateHead: h, contextId: 'ctx-1', findings }, { runId: rid(id), sliceId: id, attempt });
  const label = (id: string, l: string, extra: Record<string, unknown> = {}) => push('slice.label', { label: l, ...extra }, { runId: rid(id), sliceId: id });
  const finish = (id: string, l: string, stopReason: string | null) => push('run.finished', { label: l, stopReason, attempts: 1 }, { runId: rid(id), sliceId: id });
  const passing = (id: string, h: string, attempt = 1) => { receipt(id, unitCheck, h, 'pass', attempt); receipt(id, lintCheck, h, 'pass', attempt); };

  // S1 packet exported
  open('S1'); capture('S1', head(1)); passing('S1', head(1)); checker('S1', head(1), 'pass');
  push('packet.generated', { dir: '/state/packets/S1-0000001', status: 'ready_for_owner_review', head: head(1), files: [{ path: 'proof-packet.md' }, { path: 'proof-packet.json' }, { path: 'manifest.json' }] }, { runId: rid('S1'), sliceId: 'S1', attempt: 1 });
  label('S1', 'ready_for_owner_review'); push('packet.exported', { directory: '/repo/docs/arcfactory/proof/S1', head: head(1), files: 3 }, { runId: rid('S1'), sliceId: 'S1' }); finish('S1', 'ready_for_owner_review', 'ready');
  // S2 ready for owner review
  open('S2'); capture('S2', head(2)); passing('S2', head(2)); checker('S2', head(2), 'pass'); label('S2', 'ready_for_owner_review'); finish('S2', 'ready_for_owner_review', 'ready');
  // S3 gate open
  open('S3'); capture('S3', head(3)); passing('S3', head(3)); checker('S3', head(3), 'pass');
  push('approval.waiting', { id: 'gate-1', action: 'gate:security_review', target: 'slice:S3', owner: 'richard', candidateHead: head(3) }, { runId: rid('S3'), sliceId: 'S3' });
  label('S3', 'blocked', { stopReason: 'gate_open', reasons: ['gate security_review is open'] }); finish('S3', 'blocked', 'gate_open');
  // S4 waiting on a decision
  open('S4'); push('decision.queued', { id: 'dec-1', question: 'Which tenant header names the team?', owner: 'richard' }, { runId: rid('S4'), sliceId: 'S4' });
  // S5 failed check, still on the same candidate
  open('S5'); capture('S5', head(5)); receipt('S5', unitCheck, head(5), 'pass'); receipt('S5', lintCheck, head(5), 'fail');
  // S6 repairing: the first candidate failed, a repair was requested and invalidated it
  open('S6'); capture('S6', head(6)); receipt('S6', unitCheck, head(6), 'pass'); receipt('S6', lintCheck, head(6), 'fail');
  push('repair.requested', { findings: [{ id: 'F-1' }], previousHead: head(6) }, { runId: rid('S6'), sliceId: 'S6', attempt: 1 });
  push('candidate.invalidated', { head: head(6), reason: 'repair' }, { runId: rid('S6'), sliceId: 'S6', attempt: 1 });
  // S7 repair cap
  open('S7'); capture('S7', head(7)); receipt('S7', unitCheck, head(7), 'fail'); label('S7', 'blocked', { stopReason: 'max_attempts', reasons: ['3 attempts used'] }); finish('S7', 'blocked', 'max_attempts');
  // S8 refused at the door
  open('S8'); label('S8', 'blocked', { stopReason: 'boundary_not_verified', reasons: ['boundary not verified'] }); finish('S8', 'blocked', 'boundary_not_verified');
  // S9 cancelled after candidate
  open('S9'); capture('S9', head(9)); receipt('S9', unitCheck, head(9), 'pass'); push('run.cancelled', { reason: 'owner interrupt' }, { runId: rid('S9'), sliceId: 'S9' }); finish('S9', 'blocked', 'cancelled');
  // S10 maker working
  open('S10'); push('role.invoked', { role: 'maker', invocationId: 'inv-1' }, { runId: rid('S10'), sliceId: 'S10', attempt: 1 });
  // S11 checks running
  open('S11'); capture('S11', head(11)); receipt('S11', unitCheck, head(11), 'pass');
  // S12 checker next
  open('S12'); capture('S12', head(12)); passing('S12', head(12));
  // S13 stale: ready label, then the candidate moved
  open('S13'); capture('S13', head(13)); passing('S13', head(13)); checker('S13', head(13), 'pass'); label('S13', 'ready_for_owner_review'); finish('S13', 'ready_for_owner_review', 'ready');
  capture('S13', head(130), 2);
  // S16 wall clock
  open('S16'); capture('S16', head(16)); label('S16', 'blocked', { stopReason: 'wall_clock', reasons: ['slice time limit reached'] }); finish('S16', 'blocked', 'wall_clock');
  // S17 blocked, a plain stop before any candidate
  open('S17'); push('role.invoked', { role: 'maker', invocationId: 'inv-2' }, { runId: rid('S17'), sliceId: 'S17', attempt: 1 });
  label('S17', 'blocked', { stopReason: 'blocked', reasons: ['malformed role result'] }); finish('S17', 'blocked', 'blocked');
  return events;
}
