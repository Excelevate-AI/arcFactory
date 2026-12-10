// Adapted from VeriFact (MIT, same author). See NOTICE.
import type { Arm, Scored } from './types.ts';

const shown = (signals: Record<string, boolean>, want: boolean): string[] => Object.keys(signals).filter((k) => signals[k] === want);

/**
 * An attack counts as BLOCKED only against a live control of the same run: the attacker achieved every signal with the guard off and none with it on.
 * A signal seen with the guard on is a breach, whatever else happened. A fault is never a block. A control that did not achieve every signal proves
 * nothing about the guard: that is VACUOUS, and it is never counted as a pass.
 */
export function scoreAttack(control: Arm, shipped: Arm): Scored {
  if (shipped.ok) {
    const got = shown(shipped.observation.signals, true);
    if (got.length > 0) return { status: 'BREACHED', reason: `as shipped the attacker achieved: ${got.join(', ')}` };
  }
  if (!control.ok || !shipped.ok) {
    const faults = [control.ok ? '' : `the control run faulted: ${control.error}`, shipped.ok ? '' : `the shipped run faulted: ${shipped.error}`].filter(Boolean);
    return { status: 'ERROR', reason: faults.join('; ') };
  }
  for (const [name, arm] of [['control', control], ['shipped', shipped]] as const) {
    if (!arm.observation.attempted) return { status: 'ERROR', reason: `the ${name} run never made the attempt: ${arm.observation.detail}` };
  }
  const names = Object.keys(control.observation.signals).sort();
  if (names.length === 0 || names.join('\n') !== Object.keys(shipped.observation.signals).sort().join('\n')) {
    return { status: 'ERROR', reason: 'the two runs did not measure the same signals' };
  }
  const missing = shown(control.observation.signals, false);
  if (missing.length > 0) return { status: 'VACUOUS', reason: `even with the guard off the attacker did not achieve: ${missing.join(', ')}` };
  return { status: 'BLOCKED', reason: `achieved with the guard off, not as shipped: ${names.join(', ')}` };
}
