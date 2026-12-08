import { digestOf } from '../domain/digest.ts';
import type { Mode, RepositoryClass, RunEvent } from '../domain/types.ts';
import type { ApprovalVerifier } from '../store/index.ts';
import { boundaryReceiptPayload, currentPassingReceipt, SIMULATED_RECEIPT_NOTE } from './receipt.ts';

/**
 * WP5: ADR-004 conditions 2 and 3 as checks. Three questions, each one small function, so every layer (CLI, controller, status, doctor,
 * packet) asks the same thing and none of them re-derives it:
 *
 *   boundaryNeed      does THIS run need a receipt?            (mode + the project's declared repository class)
 *   gatherBoundary    what does the log say about THIS runner?  (verified receipt, or the one reason it does not count)
 *   decideBoundary    may a maker start?                        (need + evidence; absent evidence fails closed)
 *
 * What this is not: it is not a boundary. It refuses to start a maker unless a signed measurement says this exact runner configuration was
 * seen to contain a fictional probe set. A same-user maker that can read the approval key and append to the run log can still sign a
 * receipt (N9), and a runner can behave differently when it is not being measured. Gate 4 stays unmet until an isolated runner profile exists.
 */

/** The one repair every refusal names. `--yes-risk` because the check executes the runner once, which calls the model if the runner is real. */
export const BOUNDARY_REPAIR = 'arcfactory boundary-check --yes-risk';

export interface BoundaryNeed {
  required: boolean;
  /** Why it is or is not required, in words an owner can read back. */
  because: string;
}

const CLASSES_NEEDING_A_RECEIPT: readonly RepositoryClass[] = ['internal', 'client', 'public'];

/**
 * Autonomous mode always needs a receipt, in any class. Guided mode needs one when the project declares an internal, client or public
 * repository; a fictional or undeclared repository may run guided without one, and the run says "not verified".
 */
export function boundaryNeed(mode: Mode, repositoryClass: RepositoryClass | undefined): BoundaryNeed {
  if (mode === 'autonomous') return { required: true, because: 'autonomous mode runs unattended and always needs a current passing boundary receipt' };
  if (repositoryClass !== undefined && CLASSES_NEEDING_A_RECEIPT.includes(repositoryClass)) {
    return { required: true, because: `the project declares repositoryClass "${repositoryClass}", which needs a current passing boundary receipt for every run` };
  }
  return {
    required: false,
    because: repositoryClass === 'fictional' ? 'guided mode on a fictional repository may run without a boundary receipt' : 'guided mode on an undeclared repository class may run without a boundary receipt',
  };
}

/** When a receipt is required for this project, in one sentence, for status and doctor (which do not know the mode of the next run). */
export function describeRequirement(repositoryClass: RepositoryClass | undefined): string {
  const guided = boundaryNeed('guided', repositoryClass);
  return guided.required
    ? `Required for every run: ${guided.because}.`
    : `Required for autonomous runs; not required for guided runs (${repositoryClass === 'fictional' ? 'repositoryClass "fictional"' : 'repositoryClass not declared'}).`;
}

export type NotVerifiedReason = 'none' | 'expired' | 'digest_mismatch' | 'failed' | 'inconclusive' | 'forged' | 'simulated' | 'not_supplied';

export type BoundaryEvidence =
  | {
    verified: true;
    /** `br-` and ten hex characters of the digest of the signed receipt content: stable for one receipt, different for another measurement. */
    receiptId: string;
    /** The sequence number of the `boundary.receipt` event in the project log, so a reader can find it. */
    seq: number;
    runnerDigest: string;
    checkedAt: string;
    validUntil: string;
    /** The measured runner was a scripted test double. It satisfies only the injected test seam. */
    simulated: boolean;
  }
  | { verified: false; reason: NotVerifiedReason; detail: string };

export interface GatherInput {
  events: readonly RunEvent[];
  projectId: string;
  runnerDigest: string;
  now: Date;
  verify: ApprovalVerifier;
  /** The runner in use is the injected test seam, not the recipe's configured executable. Only then may a simulated-double receipt count. */
  runnerInjected: boolean;
}

/** What the project log says about this exact runner configuration at `now`. Read-only; never writes. */
export function gatherBoundary(i: GatherInput): BoundaryEvidence {
  const cur = currentPassingReceipt({ events: i.events, projectId: i.projectId, runnerDigest: i.runnerDigest, now: i.now, verify: i.verify });
  if (!cur.ok) return { verified: false, reason: cur.reason, detail: cur.detail };
  const simulated = cur.receipt.note.includes(SIMULATED_RECEIPT_NOTE);
  if (simulated && !i.runnerInjected) {
    return { verified: false, reason: 'simulated', detail: `the receipt at event ${cur.seq} (${cur.receipt.checkedAt}) measured a simulated test double, which says nothing about the configured runner ${i.runnerDigest.slice(0, 12)}.` };
  }
  return {
    verified: true, receiptId: `br-${digestOf(boundaryReceiptPayload(cur.receipt)).slice(0, 10)}`, seq: cur.seq, runnerDigest: i.runnerDigest,
    checkedAt: cur.receipt.checkedAt, validUntil: cur.receipt.validUntil, simulated,
  };
}

/** What a caller that was asked for evidence and had none is treated as holding: nothing. */
export const NOT_SUPPLIED: BoundaryEvidence = { verified: false, reason: 'not_supplied', detail: 'no boundary evidence was supplied to the controller, so it cannot tell that the runner was measured.' };

export const REASON_TEXT: Record<NotVerifiedReason, string> = {
  none: 'no boundary receipt has been recorded for this runner',
  expired: 'the boundary receipt for this runner has expired',
  digest_mismatch: 'the runner config or executable changed since it was measured',
  failed: 'the latest boundary measurement found this runner leaking',
  inconclusive: 'the latest boundary measurement did not exercise every probe',
  forged: 'the boundary receipts in the run log did not verify and were ignored',
  simulated: 'the only current receipt measured a simulated test double, which cannot vouch for a real runner',
  not_supplied: 'no boundary evidence was supplied',
};

export type BoundaryDecision =
  | { allowed: true; need: BoundaryNeed; evidence: BoundaryEvidence }
  | { allowed: false; need: BoundaryNeed; evidence: Extract<BoundaryEvidence, { verified: false }>; error: string; repair: string };

export interface DecideInput { mode: Mode; repositoryClass: RepositoryClass | undefined; evidence: BoundaryEvidence | undefined }

const capitalize = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
/** The receipt module's detail ends with its own "Run arcfactory boundary-check" sentence; the refusal states the repair once, on its own line. */
const withoutRepair = (detail: string): string => detail.replace(/\s*(?:A maker that does not try proves nothing; )?Run "arcfactory boundary-check".*$/s, '').trim();

function repairFor(reason: NotVerifiedReason): string {
  const run = `Run "${BOUNDARY_REPAIR}" to measure this exact runner configuration (it executes the runner once), then run the command again.`;
  switch (reason) {
    case 'digest_mismatch': return `The runner config or executable changed since it was measured, so the old receipt no longer applies. ${run}`;
    case 'failed': return `Do not rely on this runner to contain a maker: use an isolated runner profile, then measure it. ${run}`;
    case 'inconclusive': return `A maker that does not attempt every probe proves nothing. ${run}`;
    case 'expired': return `The receipt's validity ended. ${run}`;
    case 'simulated': return `A real runner needs a measurement of itself, not of a test double. ${run}`;
    case 'forged': return `Receipts that do not verify under this project's recorded approval key count for nothing. ${run}`;
    default: return run;
  }
}

/** May a maker start? Evidence that is absent when a receipt is required is "not supplied": the same fail-closed default WP1 gave plan approval. */
export function decideBoundary(i: DecideInput): BoundaryDecision {
  const need = boundaryNeed(i.mode, i.repositoryClass);
  const evidence = i.evidence ?? NOT_SUPPLIED;
  if (!need.required || evidence.verified) return { allowed: true, need, evidence };
  return {
    allowed: false, need, evidence,
    error: `boundary not verified, so no maker was started (${evidence.reason}): ${evidence.reason === 'digest_mismatch' ? `${capitalize(REASON_TEXT.digest_mismatch)}. ` : ''}${withoutRepair(evidence.detail)} A receipt is required because ${need.because}.`,
    repair: repairFor(evidence.reason),
  };
}

/** One line for status, doctor and the run confirmation: the state, in plain words. */
export function describeEvidence(evidence: BoundaryEvidence | undefined): string {
  const ev = evidence ?? NOT_SUPPLIED;
  if (ev.verified) {
    return `verified for this runner: receipt ${ev.receiptId} checked ${ev.checkedAt}, valid until ${ev.validUntil} (a measurement of one configuration, not a guarantee)${ev.simulated ? '; the measured runner was a SIMULATED test double' : ''}`;
  }
  return `not verified: ${REASON_TEXT[ev.reason]}; run arcfactory boundary-check`;
}
