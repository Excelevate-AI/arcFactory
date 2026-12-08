import type { RunEvent } from '../../src/domain/types.ts';
import { BASE, HEAD_A, HEAD_B, lintCheck, log, map, policy, receiptData, unitCheck } from '../status/fixtures.ts';

export { BASE, HEAD_A, HEAD_B, lintCheck, map, policy, unitCheck };
export const NOW = '2026-12-06T12:00:00.000Z';

/** S1 admitted, candidate HEAD_A captured, both of its required checks passed, a checker passed, label ready. */
export function readyLog() {
  const l = log();
  const { push } = l;
  push('run.started');
  push('plan.approved', { revision: 2, approver: 'richard' });
  push('slice.admitted', {}, { sliceId: 'S1' });
  push('candidate.captured', { base: BASE, head: HEAD_A, changedPaths: ['src/id.ts'] }, { sliceId: 'S1', attempt: 1 });
  push('check.receipt', receiptData(unitCheck, HEAD_A, 'pass', '2026-12-06T10:08:00.000Z'), { sliceId: 'S1', attempt: 1 });
  push('check.receipt', receiptData(lintCheck, HEAD_A, 'pass', '2026-12-06T10:09:00.000Z'), { sliceId: 'S1', attempt: 1 });
  push('checker.result', { verdict: 'pass', candidateHead: HEAD_A, contextId: 'chk-1' }, { sliceId: 'S1', attempt: 1 });
  push('slice.label', { label: 'ready_for_owner_review' }, { sliceId: 'S1' });
  return l;
}

export type Events = RunEvent[];
