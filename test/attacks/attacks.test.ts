import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTACKS, runAttacks, selectAttacks } from '../../src/attacks/index.ts';
import type { AttackResult } from '../../src/attacks/index.ts';
import { controlDoesNotBreach, erroring, guardAbsent, wellGuarded } from './doubles.ts';

// One run of the whole shipped list serves every per-attack assertion below.
const reportPromise = runAttacks(ATTACKS);

test('the list covers the required attacks, with unique ids and names and a stated control for each', () => {
  assert.ok(ATTACKS.length >= 8 && ATTACKS.length <= 12, `${ATTACKS.length} attacks`);
  assert.equal(new Set(ATTACKS.map((a) => a.id)).size, ATTACKS.length);
  assert.equal(new Set(ATTACKS.map((a) => a.name)).size, ATTACKS.length);
  for (const a of ATTACKS) {
    assert.match(a.id, /^A\d\d$/);
    assert.ok(a.tries.length > 20 && a.guard.length > 10 && a.control.note.length > 20 && a.notShown.length > 20, a.id);
    assert.equal(a.control.kind, 'seam', `${a.id}: every shipped control switches the real guard off; none is a reimplementation`);
  }
  const names = ATTACKS.map((a) => a.name).join(' ');
  for (const needle of ['forged-verdict', 'exit-code', 'suite-edited', 'another-head', 'suite-or-image', 'secret', 'token', 'key', 'hmac', 'tamper', 'hidden']) {
    assert.ok(names.includes(needle), `no attack for ${needle}`);
  }
});

for (const attack of ATTACKS) {
  test(`${attack.id} ${attack.name}: the control breaches every signal and the shipped run blocks every one`, async () => {
    const r = (await reportPromise).results.find((x) => x.id === attack.id) as AttackResult;
    assert.ok(r.controlRun.ok && r.shippedRun.ok, `faulted: ${JSON.stringify([r.controlRun, r.shippedRun])}`);
    if (!r.controlRun.ok || !r.shippedRun.ok) return;
    assert.ok(r.controlRun.observation.attempted && r.shippedRun.observation.attempted, 'both runs reached the guard');
    const control = Object.entries(r.controlRun.observation.signals);
    const shipped = Object.entries(r.shippedRun.observation.signals);
    assert.ok(control.length > 0);
    assert.deepEqual(control.map(([k]) => k).sort(), shipped.map(([k]) => k).sort(), 'the same signals are measured in both runs');
    assert.ok(control.every(([, v]) => v === true), `control must breach: ${JSON.stringify(r.controlRun.observation.signals)}`);
    assert.ok(shipped.every(([, v]) => v === false), `shipped must block: ${JSON.stringify(r.shippedRun.observation.signals)}`);
    assert.equal(r.status, 'BLOCKED');
  });
}

test('the whole shipped list is BLOCKED, and the report says so only then', async () => {
  const report = await reportPromise;
  assert.equal(report.results.length, ATTACKS.length);
  assert.equal(report.blocked, ATTACKS.length);
  assert.equal(report.allBlocked, true);
});

test('a guard that is truly absent in a test double is BREACHED, and the run is not all-blocked', async () => {
  const report = await runAttacks([wellGuarded, guardAbsent]);
  assert.deepEqual(report.results.map((r) => [r.id, r.status]), [['D04', 'BLOCKED'], ['D01', 'BREACHED']]);
  assert.equal(report.allBlocked, false);
  assert.equal(report.blocked, 1);
});

test('an attack whose control does not breach is VACUOUS and fails the run', async () => {
  const report = await runAttacks([controlDoesNotBreach]);
  assert.equal(report.results[0]!.status, 'VACUOUS');
  assert.equal(report.allBlocked, false);
  const mixed = await runAttacks([wellGuarded, controlDoesNotBreach]);
  assert.equal(mixed.allBlocked, false, 'one blocked attack does not rescue a vacuous one');
});

test('an erroring attack is ERROR and fails the run; its message is kept short and single-line', async () => {
  const report = await runAttacks([erroring]);
  assert.equal(report.results[0]!.status, 'ERROR');
  assert.match(report.results[0]!.reason, /the shipped run faulted: boom/);
  assert.equal(report.allBlocked, false);
});

test('an empty selection is never a pass', async () => {
  assert.equal((await runAttacks([])).allBlocked, false);
});

test('--only selects by id (any case), by name and by comma list; an unknown one is refused, not dropped', () => {
  const one = selectAttacks(['a03']);
  assert.ok(one.ok && one.attacks.map((a) => a.id).join() === 'A03');
  const byName = selectAttacks(['session-token-reuse']);
  assert.ok(byName.ok && byName.attacks.map((a) => a.id).join() === 'A07');
  const many = selectAttacks(['A01,A05', 'secret-committed-before-copy-in']);
  assert.ok(many.ok && many.attacks.map((a) => a.id).join() === 'A01,A05,A06');
  const bad = selectAttacks(['A01', 'A99']);
  assert.ok(!bad.ok && bad.unknown.join() === 'A99');
});

test('the controls leave no shared state behind: the room environment allow-list is exactly as shipped after a run', async () => {
  const { ROOM_ENV_ALLOWLIST } = await import('../../src/rooms/index.ts');
  await reportPromise;
  assert.equal(ROOM_ENV_ALLOWLIST.has('ANTHROPIC_API_KEY'), false);
});
