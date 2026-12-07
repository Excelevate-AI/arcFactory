// What the demo claims, as checks over what it observed. The demo exits 0 only if every one holds.
import type { Assertion, DemoResult } from './types.ts';

export const ATTEMPT_CAP = 3;
type Evidence = Omit<DemoResult, 'ok' | 'assertions' | 'artifacts' | 'secretLeaks'> & { secretLeaks?: string[] };

const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function evaluateAssertions(r: Evidence): Assertion[] {
  const j = r.judgment;
  const rec = r.recovery;
  const t = r.teammate;
  const out: Assertion[] = [];
  const add = (id: string, description: string, ok: boolean, detail: string) => out.push({ id, description, ok, detail });

  add('orientation-approved-map', 'status before the run shows the approved plan and the next ready slice',
    /APPROVED by demo-owner/.test(r.orientation.statusText) && /Next ready: S1 /.test(r.orientation.statusText), 'status text before any run');
  add('real-checks-missed-leak', 'the real required checks passed the seeded search leak on the first candidate',
    eq(j.firstAttemptReceipts, [['CHK-identity', 'pass'], ['CHK-tenant-denial', 'pass']]), JSON.stringify(j.firstAttemptReceipts));
  add('checker-finding-exact', 'the simulated checker reported the exact failed assertion and a reproduction',
    j.finding.assertion.length > 0 && j.finding.reproduction.length > 0 && j.finding.severity === 'blocker', `${j.finding.id}: ${j.finding.reproduction}`);
  add('finding-reproduces', 'the finding reproduces on the first candidate and is gone on the final one (real processes)',
    j.reproduction.onFirst.exitCode !== 0 && j.reproduction.onFinal.exitCode === 0, `exit ${j.reproduction.onFirst.exitCode} then ${j.reproduction.onFinal.exitCode}`);
  add('repair-within-cap', 'the repair happened within the attempt cap, on a new candidate',
    j.attempts > 1 && j.attempts <= ATTEMPT_CAP && j.firstHead !== j.finalHead && j.repairRequests === 1, `attempts ${j.attempts}, cap ${ATTEMPT_CAP}`);
  add('receipts-stale-after-repair', 'receipts observed on the first candidate no longer count for the final one', j.staleReceipts >= 1, `${j.staleReceipts} stale`);
  add('final-candidate-ready', 'the final candidate passed the real checks and the checker and is ready for owner review (and no more)',
    j.label === 'ready_for_owner_review' && j.finalChecker === 'pass' && j.finalReceipts.length > 0 && j.finalReceipts.every(([, s]) => s === 'pass'), `${j.label}, checker ${j.finalChecker}`);
  add('killed-hard', 'the child process died hard (exit 137) after the first check receipt', rec.childExitCode === 137, `exit ${rec.childExitCode}`);
  add('one-worktree-one-candidate', 'after the kill: one worktree and one candidate, nothing claimed ready; after resume: one candidate per attempt',
    rec.before.worktrees === 1 && rec.before.candidatesCaptured === 1 && rec.before.readyClaim === 'not_ready'
    && eq(rec.after.capturesByAttempt, { 1: 1, 2: 1 }) && rec.after.worktreesForFinalAttempt === 1, JSON.stringify(rec.after.capturesByAttempt));
  add('no-duplicate-effects', 'no effect key was recorded twice and the run started and finished once',
    rec.after.duplicateEffectKeys.length === 0 && rec.after.runStarted === 1 && rec.after.runFinished === 1 && rec.after.lock === 'free', `duplicates: ${rec.after.duplicateEffectKeys.length}`);
  add('receipt-reused-after-resume', 'the receipt observed before the kill was reused, not re-run', rec.after.identityReceiptsOnFirstHead === 1, `${rec.after.identityReceiptsOnFirstHead} receipt(s)`);
  add('export-gated', 'export without an approval wrote nothing; with the labelled demo approval it exported',
    r.packet.exportWithoutApproval === 'waiting' && !r.packet.dirExistedBeforeApproval && r.packet.exportStatus === 'exported', r.packet.exportWithoutApproval);
  add('packet-banner', 'the packet carries the SIMULATED DEMO DATA banner', t.banner && t.simulated, `banner ${t.banner}`);
  add('secret-absent', 'the fixture credential appears in no packet file and no transcript line', (r.secretLeaks ?? []).length === 0, `${(r.secretLeaks ?? []).length} leak(s)`);
  add('teammate-readback', 'from the repo and packet alone: decision, owner, candidate, gaps, next owner found; one check re-run with the same result',
    t.ok && t.decision !== null && t.owner !== null && t.nextOwner !== null && t.gaps.length > 0 && t.rerun?.same === true && t.candidate.head === j.finalHead, t.problems.join('; ') || 'ok');
  const v = r.realCheckCatches;
  add('real-check-variant', 'when the real configured test catches the leak, the failure is observed and the repair passes',
    v.firstReceipts.some(([c, s]) => c === 'CHK-tenant-denial' && s === 'fail') && v.label === 'ready_for_owner_review' && v.failedExitCode === 1, JSON.stringify(v.firstReceipts));
  const b = r.blocked;
  add('blocked-not-green', 'a faulted test runner is blocked, not green, and the packet names the missing check; a malformed role result blocks too',
    b.label === 'blocked' && b.readyClaim === 'not_ready' && b.packetStatus === 'not_ready' && b.packetText.includes('CHK-tenant-denial')
    && b.malformedRoleResult.label === 'blocked' && b.malformedRoleResult.candidate === null, `${b.label}, packet ${b.packetStatus}`);
  const h = r.humanOnly;
  add('merge-deploy-never-offered', 'merge and deploy are never allowed or offered, with or without approval, in either mode',
    h.decisions.length === 8 && h.decisions.every((d) => d.decision !== 'allow') && !h.mentionsOfferedMergeOrDeploy && h.offeredActions.every((a) => a !== 'merge' && a !== 'deploy'),
    h.decisions.map((d) => d.decision).join(','));
  const g = r.gatePath;
  add('gate-open-then-exact-approval', 'a src/auth/ slice stops at an open security_review gate; a signed approval for another head is refused; the exact demo-owner approval plus resume reaches ready (no role re-run)',
    g.firstStop === 'gate_open' && eq(g.openGates, ['security_review']) && g.readyClaimAtGate === 'not_ready'
    && g.wrongHead.signed && !g.wrongHead.verdictOk && g.wrongHead.stopReason === 'gate_open' && g.wrongHead.stillWaiting
    && g.exact.approver === 'demo-owner' && g.exact.signed && g.exact.resumedLabel === 'ready_for_owner_review' && g.exact.finalHead === g.candidateHead
    && g.exact.readyClaim === 'ready_for_owner_review' && g.makerCalls === 1 && g.checkerCalls === 1,
    `${g.firstStop}; wrong head ${g.wrongHead.verdictOk ? 'accepted' : 'refused'}; exact: ${g.exact.resumedLabel}`);
  return out;
}
