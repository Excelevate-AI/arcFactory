import { TokenStore } from '../../src/credproxy/index.ts';
import type { Attack } from '../../src/attacks/index.ts';

const BASE = { tries: 'a test double', guard: 'none', control: { kind: 'reimplementation' as const, note: 'a double' }, notShown: 'nothing: it is a double' };

/** An attack whose guard is TRULY ABSENT: the "shipped" run uses the same naive store as the control, so the attacker wins both times. */
export const guardAbsent: Attack = {
  ...BASE, id: 'D01', name: 'double-guard-absent',
  async run() {
    const store = new TokenStore(() => 0, 60_000, ['revoke', 'expiry']);
    const t = store.issue('builder');
    store.revoke(t);
    return { attempted: true, signals: { tokenWorksAfterRevoke: store.roleOf([t]) !== undefined }, detail: 'a store that never revokes, in both runs' };
  },
};

/** The attack does not work even with the guard off (a control that cannot breach): VACUOUS, never a pass. */
export const controlDoesNotBreach: Attack = {
  ...BASE, id: 'D02', name: 'double-vacuous',
  async run() { return { attempted: true, signals: { x: false }, detail: 'the attack achieves nothing in either run' }; },
};

/** A fault in the shipped run: ERROR, never a pass. */
export const erroring: Attack = {
  ...BASE, id: 'D03', name: 'double-error',
  async run(guard) {
    if (guard === 'on') throw new Error('boom: the shipped run faulted');
    return { attempted: true, signals: { x: true }, detail: 'control ok' };
  },
};

/** Properly guarded: breaches with the guard off, not with it on. */
export const wellGuarded: Attack = {
  ...BASE, id: 'D04', name: 'double-blocked',
  async run(guard) { return { attempted: true, signals: { x: guard === 'off' }, detail: 'blocked' }; },
};
