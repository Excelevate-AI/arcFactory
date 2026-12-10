import type { ApprovalLedger } from '../policy/index.ts';
import { loadSuite, suiteRequirements } from './suite.ts';

/**
 * What the private state directory and the signed records say about ONE hidden suite at one moment. Evidence only: the CLI gathers it and hands it to the
 * controller, which decides for itself whether a judge check may run. It proves that the owner approved exactly this content, not that the tests are good.
 */
export type JudgeSuiteEvidence =
  | { state: 'approved'; suiteId: string; digest: string; regression: boolean; requirements: string[]; approval: { approver: string; approvalId: string; at: string; seq: number } }
  | { state: 'not_approved'; suiteId: string; digest: string; regression: boolean; requirements: string[] }
  | { state: 'stale'; suiteId: string; digest: string; approvedDigest: string; approvalId: string; regression: boolean; requirements: string[] }
  | { state: 'forged'; suiteId: string; digest: string; detail: string; regression: boolean; requirements: string[] }
  | { state: 'unreadable'; suiteId: string; detail: string };

export type JudgeLedgerView = Pick<ApprovalLedger, 'judgeSuiteApprovals' | 'forgedJudgeSuites' | 'keyProblem'>;

export const JUDGE_APPROVE = (suiteId: string): string => `arcfactory judge approve ${suiteId} --as "<Name>"`;

/** Reads the suite (verifying every digest) and reconciles it with the signed approvals. Read-only. */
export function gatherJudgeSuite(i: { stateDir: string; projectId: string; suiteId: string; ledger: JudgeLedgerView; /** ATTACK-CONTROL SEAM: only `arcfactory attacks` passes this, for its control run, to show the guard is what stops the attack. No command, recipe or option reaches it; the default is the guard on. `digest`: an approval of any digest of the suite counts. */ guardOff?: readonly 'digest'[] }): JudgeSuiteEvidence {
  const loaded = loadSuite(i.stateDir, i.suiteId);
  if (!loaded.ok) return { state: 'unreadable', suiteId: i.suiteId, detail: loaded.errors.join('; ') };
  const { digest, regression } = loaded.value.manifest;
  const requirements = suiteRequirements(loaded.value);
  const mine = i.ledger.judgeSuiteApprovals.filter((r) => r.projectId === i.projectId && r.suiteId === i.suiteId);
  const exact = [...mine].reverse().find((r) => i.guardOff?.includes('digest') === true || r.suiteDigest === digest);
  if (exact) return { state: 'approved', suiteId: i.suiteId, digest, regression, requirements, approval: { approver: exact.approver, approvalId: exact.approvalId, at: exact.at, seq: exact.seq } };
  const last = mine.at(-1);
  if (last) return { state: 'stale', suiteId: i.suiteId, digest, approvedDigest: last.suiteDigest, approvalId: last.approvalId, regression, requirements };
  if (i.ledger.forgedJudgeSuites.length > 0) {
    const events = i.ledger.forgedJudgeSuites.slice(0, 3).map((f) => `event ${f.seq} judge.suite.approved (${f.reason})`).join(', ');
    return { state: 'forged', suiteId: i.suiteId, digest, regression, requirements, detail: `${events} ${i.ledger.forgedJudgeSuites.length === 1 ? 'was' : 'were'} ignored${i.ledger.keyProblem ? `: ${i.ledger.keyProblem}` : ''}` };
  }
  return { state: 'not_approved', suiteId: i.suiteId, digest, regression, requirements };
}

const short = (d: string): string => d.slice(0, 12);

/** One honest line for status, doctor and `judge show`. */
export function describeJudgeSuite(e: JudgeSuiteEvidence): string {
  switch (e.state) {
    case 'approved': return `Suite ${e.suiteId}: APPROVED by ${e.approval.approver} (digest ${short(e.digest)}, event ${e.approval.seq}); judges ${e.requirements.join(', ')}${e.regression ? '; regression suite' : ''}. The approval covers the exact tests and labels; it does not prove the tests are good.`;
    case 'not_approved': return `Suite ${e.suiteId}: NOT APPROVED (digest ${short(e.digest)}). Run "${JUDGE_APPROVE(e.suiteId)}" after review.`;
    case 'stale': return `Suite ${e.suiteId}: CHANGED since it was approved (digest ${short(e.digest)}, approved ${short(e.approvedDigest)}). Run "${JUDGE_APPROVE(e.suiteId)}" again after review.`;
    case 'forged': return `Suite ${e.suiteId}: NOT APPROVED, a record did not verify: ${e.detail}.`;
    case 'unreadable': return `Suite ${e.suiteId}: UNUSABLE: ${e.detail}.`;
  }
}
