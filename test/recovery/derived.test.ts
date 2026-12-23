// Plan P0 #3 (marshal-factory-v2's "projections are a fold of the log, rebuilt and checked"): arcFactory keeps no cached projection, so the equivalent guarantee is
// that status is a pure function of the log. Deep-frozen events must not be mutated, and the same log read again from disk after a reopen gives the identical status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice, makeIdSource } from '../../src/controller/index.ts';
import { openRunStore } from '../../src/store/index.ts';
import { projectStatus, renderStatus } from '../../src/status/index.ts';
import { eventsOf, finishingRunner, makeRecoveryProject } from './faults.ts';
import { RUN_ID } from './fixtures.ts';

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]); }
  return v;
}

test('status is derived only: a deep-frozen log is not mutated, and a re-read log after reopening the store gives the same status text and model', async () => {
  const p = makeRecoveryProject();
  try {
    const r = finishingRunner();
    await runSlice(p.deps({ runner: r.runner, ids: makeIdSource('d') }), { sliceId: 'S1', runId: RUN_ID });
    const events = deepFreeze(eventsOf(p));
    const input = { map: p.map, policy: p.policy, events, now: '2026-12-06T10:30:00.000Z' };
    const a = projectStatus(input);
    const reopened = openRunStore(p.stateDir, { now: () => new Date('2026-12-06T10:30:00.000Z') });
    assert.ok(reopened.ok);
    const again = reopened.value.read();
    assert.ok(again.ok);
    const b = projectStatus({ ...input, events: again.value });
    assert.deepEqual(b, a);
    assert.equal(renderStatus(b), renderStatus(a));
    assert.equal(a.ready.claim, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});
