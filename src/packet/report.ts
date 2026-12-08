import type { Candidate, CheckReceipt, CheckerResult, Slice } from '../domain/types.ts';
import { redact } from './redact.ts';
import type { Readiness } from './types.ts';

export interface FiveLineInput {
  slice: Slice;
  candidate: Candidate;
  receipts: CheckReceipt[];
  checkerResult: CheckerResult | null;
  readiness: Readiness;
  pendingApprovals: { action: string; target: string }[];
  assumptions: string[];
  simulated?: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The arcStack five-line report (AF-034): exactly five lines, each tied to the exact candidate. */
export function fiveLineReport(input: FiveLineInput): string[] {
  const { slice, candidate, receipts, readiness } = input;
  const head7 = candidate.head.slice(0, 7);

  const current = new Map<string, CheckReceipt>();
  for (const r of [...receipts].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    if (r.candidateHead === candidate.head) current.set(r.checkId, r);
  }
  const count = (s: CheckReceipt['state']) => [...current.values()].filter((r) => r.state === s).length;
  const expected = [...new Set([...slice.checkIds, ...current.keys()])];
  const planned = expected.filter((id) => !current.has(id)).map((id) => {
    const stale = receipts.filter((r) => r.checkId === id && r.candidateHead !== candidate.head).length;
    return stale ? `${id} (${plural(stale, 'stale receipt')} ignored)` : id;
  });
  const checker = input.checkerResult
    ? (input.checkerResult.candidateHead === candidate.head ? input.checkerResult.verdict : 'stale')
    : 'not run';
  const approvals = input.pendingApprovals.map((a) => `${a.action} on ${a.target}`);
  const assumptions = input.assumptions;

  const next = readiness.state === 'ready_for_owner_review'
    ? `owner review of candidate ${head7} (ready for owner review, not accepted, merged or deployed).`
    : `resolve: ${readiness.reasons[0] ?? 'readiness is not established'} (candidate ${head7} is not ready).`;

  const lines = [
    `Change: ${input.simulated ? '[SIMULATED DEMO DATA] ' : ''}${slice.id} "${slice.title}" candidate ${head7} on base ${candidate.base.slice(0, 7)}, ${plural(candidate.changedPaths.length, 'file')} changed.`,
    `Evidence: executed ${current.size} of ${expected.length} checks on ${head7}: pass ${count('pass')}, fail ${count('fail')}, blocked ${count('blocked')}; planned, not yet run: ${planned.join(', ') || 'none'}; checker: ${checker}.`,
    `Waiting decision: ${approvals.join('; ') || 'none'}.`,
    `Assumption: ${assumptions.join('; ') || 'none recorded'}.`,
    `Next action: ${next}`,
  ];
  return lines.map((l) => redact(l.replace(/\s*\r?\n\s*/g, ' ')).text);
}
