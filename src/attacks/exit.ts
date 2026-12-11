import type { AttackResult } from './types.ts';

/** `arcfactory attacks` exit codes. 3 (usage) is decided before anything runs. */
export const ATTACKS_EXIT = { allBlocked: 0, breached: 1, vacuous: 4, error: 5 } as const;

/**
 * 0 only when at least one attack ran and every one is BLOCKED. Otherwise the most serious outcome decides: BREACHED (1), then ERROR (5: a run faulted, so nothing
 * is known), then VACUOUS (4: the control did not succeed, so the attack proves nothing). An empty selection is never a pass and reads as ERROR.
 */
export function attacksExitCode(results: readonly Pick<AttackResult, 'status'>[]): number {
  if (results.some((r) => r.status === 'BREACHED')) return ATTACKS_EXIT.breached;
  if (results.length === 0 || results.some((r) => r.status === 'ERROR')) return ATTACKS_EXIT.error;
  if (results.some((r) => r.status === 'VACUOUS')) return ATTACKS_EXIT.vacuous;
  return ATTACKS_EXIT.allBlocked;
}
