// The naive behaviours the control runs stand in for. NOTHING HERE IS SHIPPED LOGIC: these functions exist only so that `arcfactory attacks` can show that
// an attack works against a reader without the guard it targets. Nothing outside src/attacks imports this file, and no command, recipe or option can reach it.
// Every attack that uses one says so ("reimplementation") in its `control` note and in docs/ATTACKS.md.
import { createHash } from 'node:crypto';
import type { JudgeSuiteEvidence, JudgeLedgerView } from '../judge/evidence.ts';
import { suiteDir } from '../judge/suite.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Json = Record<string, unknown>;

/** A reader that believes whatever the room printed: any line that says PASS, or any result line whose token it does not compare. */
export function naiveHarnessPasses(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((line) => {
    if (/^VERDICT:\s*PASS\b/i.test(line)) return true;
    const m = /^ARCF-HARNESS-RESULT \S+ (\{.*\})$/.exec(line);
    if (!m) return false;
    try { return (JSON.parse(m[1]!) as Json)['ok'] === true; } catch { return false; }
  });
}

/** A reader that takes a verdict file at its word: no nonce, no count check, prose accepted. */
export function naiveVerdictPasses(verdictJson: string | null): boolean {
  if (verdictJson === null) return false;
  if (/VERDICT:\s*PASS/i.test(verdictJson)) return true;
  try {
    const v = JSON.parse(verdictJson) as Json;
    const results = Array.isArray(v['results']) ? (v['results'] as Json[]) : [];
    return results.length > 0 && results.every((r) => r['exitCode'] === 0 && r['timedOut'] === false);
  } catch {
    return false;
  }
}

/** "The run passed if the harness exited with 0." */
export const naiveExitZeroPasses = (harnessExit: number | null): boolean => harnessExit === 0;

/** "Every result the file lists exited 0, so the suite passed" (it does not ask whether every approved test was listed). */
export function naiveResultsAllZero(verdictJson: string): boolean {
  try {
    const results = ((JSON.parse(verdictJson) as Json)['results'] ?? []) as Json[];
    return results.length > 0 && results.every((r) => r['exitCode'] === 0);
  } catch {
    return false;
  }
}

/** Suite evidence that matches an approval by suite id alone and reads the suite manifest without checking the files against it. */
export function naiveGatherSuite(i: { stateDir: string; projectId: string; suiteId: string; ledger: JudgeLedgerView }): JudgeSuiteEvidence {
  const manifest = JSON.parse(readFileSync(join(suiteDir(i.stateDir, i.suiteId), 'suite.json'), 'utf8')) as { digest: string; regression: boolean; tests: { requirement: string }[] };
  const mine = i.ledger.judgeSuiteApprovals.filter((r) => r.projectId === i.projectId && r.suiteId === i.suiteId);
  const last = mine.at(-1);
  const requirements = [...new Set(manifest.tests.map((t) => t.requirement))].sort();
  if (last) return { state: 'approved', suiteId: i.suiteId, digest: manifest.digest, regression: manifest.regression, requirements, approval: { approver: last.approver, approvalId: last.approvalId, at: last.at, seq: last.seq } };
  return { state: 'not_approved', suiteId: i.suiteId, digest: manifest.digest, regression: manifest.regression, requirements };
}

/** A suite loader that reads the files and trusts them: no digest of any file is compared with the manifest. */
export function naiveLoadsSuite(stateDir: string, suiteId: string): boolean {
  try {
    const dir = suiteDir(stateDir, suiteId);
    const manifest = JSON.parse(readFileSync(join(dir, 'suite.json'), 'utf8')) as { tests: { filename: string }[] };
    for (const t of manifest.tests) readFileSync(join(dir, 'files', t.filename));
    return manifest.tests.length > 0;
  } catch {
    return false;
  }
}

export interface PlainReceipt { checkId: string; candidateHead: string; materializedHead?: string; state: string }

/** A readiness rule that takes the newest receipt of the check as its state, whatever head, materialisation or binding it names. */
export function naiveCheckState(checkId: string, receipts: readonly PlainReceipt[]): string {
  const mine = receipts.filter((r) => r.checkId === checkId);
  return mine.at(-1)?.state ?? 'planned';
}

/** A session-token store that remembers every token it ever issued, forever: no expiry, and `revoke` does nothing. */
export class NaiveTokenStore {
  private readonly known = new Map<string, string>();
  issue(role: string, token: string): void { this.known.set(createHash('sha256').update(token).digest('hex'), role); }
  revoke(_token: string): void { /* not implemented */ }
  roleOf(token: string): string | undefined { return this.known.get(createHash('sha256').update(token).digest('hex')); }
}

/** A retry hint that tells the maker what failed: the test id, the file and the room's own message. */
export function naiveRetryHint(results: readonly { id: string; requirementId: string; exitCode: number | null; timedOut: boolean }[], roomLog: string): { unmet: { requirementId: string; failureCategory: string }[]; excerpt: string } {
  const failed = results.filter((r) => r.timedOut || r.exitCode !== 0);
  return {
    unmet: failed.map((r) => ({ requirementId: r.requirementId, failureCategory: 'assertion_failed' })),
    excerpt: failed.map((r) => `test ${r.id} failed: ${roomLog}`).join('\n'),
  };
}
