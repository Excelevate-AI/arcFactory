import type { RunOutcome } from '../controller/index.ts';

/** Answer from a provider readback: the thing exists, does not exist, or the probe cannot tell. */
export type ProbeAnswer = 'present' | 'absent' | 'unknown';

/**
 * The provider seam (git remote, PR host). Injected so tests need no network; the default answers `unknown`,
 * so an external effect that cannot be read back stays blocked and is never retried blindly (NFR-04).
 */
export interface ProviderProbe {
  pushedRef(ref: string): Promise<ProbeAnswer> | ProbeAnswer;
  prExists(key: string): Promise<ProbeAnswer> | ProbeAnswer;
}

export interface ResumeOptions { runId?: string; probe?: ProviderProbe }

export interface ReconciledEffect {
  idempotencyKey: string;
  kind: string;
  target: string;
  /**
   * confirmed: reality matches, `effect.confirmed` written (reconciled:true).
   * recreate: what existed was wrong and was removed; the controller re-creates it under the same key.
   * retry_safe: provably not done; the same key may be repeated without duplicating anything.
   * rewrite: partial output; it is rewritten deterministically.
   * blocked: outcome unknown; never replayed.
   */
  action: 'confirmed' | 'recreate' | 'retry_safe' | 'rewrite' | 'blocked';
  detail: string;
}

export interface Blocker {
  kind: 'writer_lock' | 'state_dir' | 'effect_unknown' | 'drift';
  /** The failed stage, per NFR-08. */
  stage: string;
  /** Whether work changed (an effect may have happened, or the candidate moved). */
  workChanged: boolean;
  what: string;
  /** The one safe recovery action. */
  instruction: string;
  key?: string;
}

export interface ResumeOutcome {
  runId: string;
  state: 'resumed' | 'blocked' | 'nothing_to_resume' | 'already_finished';
  reconciled: ReconciledEffect[];
  blockers: Blocker[];
  candidate: { head: string; preserved: boolean; invalidated: boolean } | null;
  safeNextAction: string;
  outcome?: RunOutcome;
}

export type InspectReport = Omit<ResumeOutcome, 'state' | 'outcome'> & {
  state: 'resumable' | 'blocked' | 'nothing_to_resume' | 'already_finished';
};
