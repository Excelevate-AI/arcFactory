// Adapted from VeriFact (MIT, same author). See NOTICE.
import type { TestResult, Verdict } from './verdict.ts';

export type FailureCategory = 'assertion_failed' | 'timeout' | 'exit_nonzero';

export interface RetryHint {
  verdict: Verdict;
  /** Only the owner-approved requirement id and a coarse category per unmet requirement. */
  unmet: { requirementId: string; failureCategory: FailureCategory }[];
}

const MAX_ID = 40;

/**
 * What a failed judge run may tell the maker, and the only judge text that may enter a receipt excerpt (the repair loop copies excerpts into the
 * maker's briefs). Never a test id, a file name, a source line, an expected or actual value, a stack trace, a log or the verdict reason.
 * `could_not_check` carries no detail at all: it is no statement about the code.
 */
export function redactForRetry(v: { verdict: Verdict; results: readonly TestResult[] }, guardOff?: readonly 'testId'[]): RetryHint {
  if (v.verdict !== 'fail') return { verdict: v.verdict, unmet: [] };
  const seen = new Set<string>();
  const unmet: RetryHint['unmet'] = [];
  for (const r of v.results) {
    if (!r.timedOut && r.exitCode === 0) continue;
    const failureCategory: FailureCategory = r.timedOut ? 'timeout' : r.exitCode === 1 ? 'assertion_failed' : 'exit_nonzero';
    // `guardOff` is an ATTACK-CONTROL SEAM: only `arcfactory attacks` passes it, for its control run, to show the guard is what stops the attack. No command, recipe or option reaches it; the default is the guard on. `testId`: the hidden test's own id is passed on in place of the requirement id.
    const requirementId = String(guardOff?.includes('testId') === true ? r.id : r.requirementId).replace(/[^A-Za-z0-9-]/g, '?').slice(0, MAX_ID);
    const key = `${requirementId}\0${failureCategory}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unmet.push({ requirementId, failureCategory });
  }
  return { verdict: 'fail', unmet };
}
