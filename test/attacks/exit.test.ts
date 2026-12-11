import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTACKS_EXIT, attacksExitCode } from '../../src/attacks/index.ts';
import type { Status } from '../../src/attacks/index.ts';

const of = (...s: Status[]) => attacksExitCode(s.map((status) => ({ status })));

test('exit 0 only when every attack is BLOCKED', () => {
  assert.equal(of('BLOCKED', 'BLOCKED'), 0);
});
test('one code per outcome, and the most serious outcome decides: BREACHED 1, then ERROR 5, then VACUOUS 4', () => {
  assert.equal(of('BLOCKED', 'VACUOUS'), 4);
  assert.equal(of('BLOCKED', 'ERROR'), 5);
  assert.equal(of('VACUOUS', 'ERROR'), 5);
  assert.equal(of('VACUOUS', 'BREACHED'), 1);
  assert.equal(of('ERROR', 'BREACHED', 'VACUOUS'), 1);
});
test('an empty selection is never a pass', () => {
  assert.equal(of(), ATTACKS_EXIT.error);
  assert.notEqual(of(), 0);
});
test('the codes are distinct and none collides with the CLI codes 2 (waiting) and 3 (usage)', () => {
  const codes = Object.values(ATTACKS_EXIT);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(!codes.includes(2 as never) && !codes.includes(3 as never));
});
