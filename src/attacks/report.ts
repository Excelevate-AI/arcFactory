import { sanitize } from '../packet/index.ts';
import type { Arm, AttackResult, Status } from './types.ts';

export const ATTACKS_SCHEMA = 'arcfactory.attacks/1';

const ACHIEVED = (arm: Arm): string => {
  if (!arm.ok) return `FAULT: ${sanitize(arm.error)}`;
  const got = Object.keys(arm.observation.signals).filter((k) => arm.observation.signals[k]);
  const missed = Object.keys(arm.observation.signals).filter((k) => !arm.observation.signals[k]);
  return `attacker achieved ${got.length > 0 ? got.join(', ') : 'nothing'}${missed.length > 0 ? `; did not achieve ${missed.join(', ')}` : ''}`;
};

const MEANING: Record<Status, string> = {
  BLOCKED: 'the attack works without the guard and fails as shipped',
  BREACHED: 'the attack succeeded against the code as shipped',
  VACUOUS: 'the attack did not work even without the guard, so this run says nothing about the guard (not a pass)',
  ERROR: 'a run faulted or never reached the guard, so this run says nothing (not a pass)',
};

export function renderAttacks(results: readonly AttackResult[]): string {
  const out: string[] = [
    'ARCFACTORY ATTACKS',
    '',
    'Each attack runs twice against the same real code: once with its guard turned off (the control: it must succeed, or the result is VACUOUS) and once as shipped (it must fail).',
    'Host-side library attacks only: no Docker, no network, no model call. A BLOCKED line is bounded by its own "does not show" line; it is not a security guarantee, and Release Gate 4 is not met (ADR-004).',
    '',
  ];
  for (const r of results) {
    out.push(
      `${r.id} ${r.name}: ${r.status}`,
      `  tries:       ${sanitize(r.tries)}`,
      `  guard:       ${sanitize(r.guard)}`,
      `  control:     guard off by ${r.control.kind === 'seam' ? 'a seam in the shipped code' : 'a reimplementation of the naive behaviour'}. ${sanitize(r.control.note)}`,
      `  control run: ${ACHIEVED(r.controlRun)}`,
      `  shipped run: ${ACHIEVED(r.shippedRun)}`,
      `  result:      ${r.status}: ${MEANING[r.status]}.${r.status === 'BLOCKED' ? '' : ` ${sanitize(r.reason)}`}`,
      `  does NOT show: ${sanitize(r.notShown)}`,
      '',
    );
  }
  const count = (s: Status): number => results.filter((r) => r.status === s).length;
  out.push(`${count('BLOCKED')} of ${results.length} BLOCKED; ${count('BREACHED')} BREACHED; ${count('VACUOUS')} VACUOUS; ${count('ERROR')} ERROR. VACUOUS and ERROR are never counted as a pass.`);
  out.push(results.length > 0 && count('BLOCKED') === results.length ? 'Every selected attack was blocked.' : 'Not every selected attack was blocked: this run is a failure.');
  return `${out.join('\n')}\n`;
}

const armJson = (arm: Arm) => (arm.ok ? { ok: true, attempted: arm.observation.attempted, signals: arm.observation.signals, detail: arm.observation.detail } : { ok: false, error: arm.error });

export function attacksJson(results: readonly AttackResult[]) {
  const count = (s: Status): number => results.filter((r) => r.status === s).length;
  return {
    schema: ATTACKS_SCHEMA,
    summary: { total: results.length, blocked: count('BLOCKED'), breached: count('BREACHED'), vacuous: count('VACUOUS'), error: count('ERROR'), allBlocked: results.length > 0 && count('BLOCKED') === results.length },
    results: results.map((r) => ({
      id: r.id, name: r.name, status: r.status, reason: r.reason, tries: r.tries, guard: r.guard, control: r.control, notShown: r.notShown,
      controlRun: armJson(r.controlRun), shippedRun: armJson(r.shippedRun),
    })),
  };
}
