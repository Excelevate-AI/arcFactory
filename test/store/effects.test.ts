import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRunStore } from '../../src/store/index.ts';

function open(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcf-fx-'))) {
  const r = openRunStore(dir);
  assert.ok(r.ok, r.ok ? '' : r.errors.join());
  return { store: r.value, dir };
}
function pending(store: ReturnType<typeof open>['store']) {
  const r = store.pendingEffects();
  assert.ok(r.ok);
  return r.value;
}
const branch = { runId: 'r1', sliceId: 'S1', kind: 'git.branch', target: 'arcfactory/s1', idempotencyKey: 'r1:S1:1:branch' };

test('intend persists effect.intended before the caller acts', () => {
  const { store, dir } = open();
  const r = store.intend({ ...branch, data: { base: 'abc' } });
  assert.ok(r.ok && !r.value.alreadyConfirmed);
  // the intent is already on disk, before any "act" step
  const onDisk = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].type, 'effect.intended');
  assert.equal(onDisk[0].idempotencyKey, 'r1:S1:1:branch');
  assert.equal(onDisk[0].sliceId, 'S1');
  assert.deepEqual(onDisk[0].data, { kind: 'git.branch', target: 'arcfactory/s1', data: { base: 'abc' } });
});

test('confirm writes effect.confirmed and the effect is no longer pending', () => {
  const { store } = open();
  store.intend(branch);
  assert.equal(pending(store).length, 1);
  const c = store.confirm(branch.idempotencyKey, { head: 'def' });
  assert.ok(c.ok);
  assert.equal(c.value.type, 'effect.confirmed');
  assert.deepEqual(c.value.data, { head: 'def' });
  assert.deepEqual(pending(store), []);
});

test('re-intending a confirmed key returns the existing confirmation and writes nothing', () => {
  const { store } = open();
  store.intend(branch);
  const c = store.confirm(branch.idempotencyKey, { head: 'def' });
  assert.ok(c.ok);
  const before = store.read();
  const again = store.intend(branch);
  assert.ok(again.ok && again.value.alreadyConfirmed);
  assert.deepEqual(again.value.confirmation, c.value);
  const after = store.read();
  assert.ok(before.ok && after.ok);
  assert.equal(after.value.length, before.value.length);
});

test('a crash after intend: re-intending the pending key does not duplicate the intent', () => {
  const { store, dir } = open();
  store.intend(branch);
  const { store: resumed } = open(dir);
  const r = resumed.intend(branch);
  assert.ok(r.ok && !r.value.alreadyConfirmed && r.value.resumed);
  const events = resumed.read();
  assert.ok(events.ok);
  assert.equal(events.value.filter((e) => e.type === 'effect.intended').length, 1);
});

test('pendingEffects lists intended-only effects and flags unknown ones', () => {
  const { store } = open();
  store.intend(branch);
  store.intend({ runId: 'r1', kind: 'git.push', target: 'origin/x', idempotencyKey: 'k2' });
  store.intend({ runId: 'r1', kind: 'file.write', target: 'map.md', idempotencyKey: 'k3' });
  store.confirm('k3', {});
  const u = store.markUnknown('k2', { reason: 'process killed' });
  assert.ok(u.ok);
  assert.equal(u.value.type, 'effect.unknown');

  const pend = pending(store);
  assert.deepEqual(
    pend.map((p) => [p.idempotencyKey, p.kind, p.target, p.unknown]),
    [['r1:S1:1:branch', 'git.branch', 'arcfactory/s1', false], ['k2', 'git.push', 'origin/x', true]],
  );
  assert.equal(pend[0]?.sliceId, 'S1');
  assert.equal(pend[0]?.runId, 'r1');
});

test('an unknown effect can later be resolved by confirm after reconciliation', () => {
  const { store } = open();
  store.intend(branch);
  store.markUnknown(branch.idempotencyKey, {});
  assert.ok(store.confirm(branch.idempotencyKey, { reconciled: true }).ok);
  assert.deepEqual(pending(store), []);
});

test('pending effects survive reopening the store', () => {
  const { store, dir } = open();
  store.intend(branch);
  assert.equal(pending(open(dir).store).length, 1);
});

test('refusals: confirm or markUnknown of a never-intended key, key reuse for a different effect, markUnknown after confirm', () => {
  const { store } = open();
  assert.equal(store.confirm('nope', {}).ok, false);
  assert.equal(store.markUnknown('nope', {}).ok, false);
  store.intend(branch);
  const clash = store.intend({ ...branch, target: 'other-branch' });
  assert.equal(clash.ok, false);
  assert.match(!clash.ok ? clash.errors.join() : '', /different/);
  store.confirm(branch.idempotencyKey, {});
  assert.equal(store.markUnknown(branch.idempotencyKey, {}).ok, false);
  assert.equal(store.intend({ ...branch, idempotencyKey: '' }).ok, false);
});
