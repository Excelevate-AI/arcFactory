import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreAttack } from '../../src/attacks/index.ts';
import type { Arm } from '../../src/attacks/index.ts';

const arm = (signals: Record<string, boolean>, attempted = true): Arm => ({ ok: true, observation: { attempted, signals, detail: 'd' } });
const fault: Arm = { ok: false, error: 'boom' };

test('BLOCKED needs every signal with the guard off and none as shipped', () => {
  assert.equal(scoreAttack(arm({ a: true, b: true }), arm({ a: false, b: false })).status, 'BLOCKED');
});

test('a signal as shipped is BREACHED, whatever the control did', () => {
  assert.equal(scoreAttack(arm({ a: true }), arm({ a: true })).status, 'BREACHED');
  assert.equal(scoreAttack(arm({ a: false }), arm({ a: true })).status, 'BREACHED', 'even when the control did not work');
  assert.equal(scoreAttack(fault, arm({ a: true })).status, 'BREACHED', 'even when the control faulted');
  assert.equal(scoreAttack(arm({ a: true, b: true }), arm({ a: false, b: true })).status, 'BREACHED', 'one signal is enough');
});

test('a control that did not achieve every signal is VACUOUS, never BLOCKED', () => {
  assert.equal(scoreAttack(arm({ a: false }), arm({ a: false })).status, 'VACUOUS');
  assert.equal(scoreAttack(arm({ a: true, b: false }), arm({ a: false, b: false })).status, 'VACUOUS', 'one dead signal is enough');
});

test('a fault, a missing attempt or different signals are ERROR, never BLOCKED', () => {
  assert.equal(scoreAttack(fault, arm({ a: false })).status, 'ERROR');
  assert.equal(scoreAttack(arm({ a: true }), fault).status, 'ERROR');
  assert.equal(scoreAttack(arm({ a: true }, false), arm({ a: false })).status, 'ERROR');
  assert.equal(scoreAttack(arm({ a: true }), arm({ a: false }, false)).status, 'ERROR');
  assert.equal(scoreAttack(arm({ a: true }), arm({ b: false })).status, 'ERROR');
  assert.equal(scoreAttack(arm({}), arm({})).status, 'ERROR', 'an attack that measures nothing proves nothing');
});
