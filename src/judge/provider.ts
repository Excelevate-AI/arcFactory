import type { Sha } from '../domain/types.ts';
import type { RetryHint } from './retry.ts';
import type { JudgeSuite } from './suite.ts';
import type { Verdict } from './verdict.ts';

/**
 * Why a judge run ended as `could_not_check`. A fixed vocabulary, so nothing a test, the code under test or the room printed can ride along into a
 * receipt (the repair loop copies receipt text into the maker's brief).
 */
export const JUDGE_REASON_CODES = [
  'suite_not_approved', 'suite_changed', 'suite_unreadable', 'secret_scan_blocked', 'snapshot_failed', 'image_unavailable', 'does_not_discriminate',
  'control_unfinished', 'rests_on_exit_codes', 'debugger_opened', 'room_error', 'incomplete', 'no_verdict', 'invalid_input', 'provider_unavailable', 'provider_malformed',
] as const;
export type JudgeReasonCode = typeof JUDGE_REASON_CODES[number];

/** What a judge says about one candidate head. */
export interface JudgeResult {
  /** `pass`: every hidden test passed on the harness's own report. `fail`: at least one did not. `could_not_check`: no evidence either way. Never a pass by default. */
  verdict: Verdict;
  /** Set for `could_not_check`, null otherwise. */
  reasonCode: JudgeReasonCode | null;
  /** One sentence that may name requirement ids and nothing else from the suite (no test id, file name, source, value or output). Safe for a receipt. */
  reason: string;
  /** The head this verdict is about. The controller refuses a result for any other. */
  candidateHead: Sha;
  /** The digest of the exact suite that ran. The controller refuses a result for any other. */
  suiteDigest: string;
  /** The image id (`sha256:...`) the room ran from. */
  imageId: string;
  /** The requirement ids the suite is evidence for (all of them, whatever the verdict). */
  requirements: string[];
  /** For `fail`: the requirements not met, with a coarse category. Empty otherwise. */
  unmet: RetryHint['unmet'];
  durationMs: number;
}

export interface JudgeOptions {
  /** The repository (or a worktree of it) whose object database holds the candidate head. */
  repoRoot: string;
  /** The suite digest the owner approved. A provider refuses a suite with any other digest, whatever the caller says. */
  approvedSuiteDigest: string;
  /** Aborts when the controller's deadline passes. */
  signal?: AbortSignal;
  timeoutMs: number;
}

/**
 * The judge seam, like `CiProvider`: the controller asks it for a verdict on exactly one head with exactly one approved suite and treats the answer as
 * checked only for the head, the suite and the image id it names. The provider is trusted host code, not an adversary (review #3, L3): a pass is its own
 * statement, and the image id and suite digest it echoes could be made up by a bad one. A fake is enough to test the controller.
 */
export interface JudgeProvider {
  readonly name: string;
  /** The identity of the judge image receipts are bound to (a docker image id). Rejects when it cannot be known. */
  imageId(opts?: { signal?: AbortSignal }): Promise<string>;
  judge(candidateHead: Sha, suite: JudgeSuite, opts: JudgeOptions): Promise<JudgeResult>;
}
