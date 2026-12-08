import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { resumeRun } from '../../src/recovery/index.ts';
import { checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from '../controller/harness.ts';
import { eventsOf, statusOf, worktreesFor } from './faults.ts';

test('a cancelled run keeps its candidate and resumes under the same run id: only the unfinished checker runs', async () => {
  const ac = new AbortController();
  const first = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => { ac.abort(); return checkerPasses()(inv); } });
  const p = makeProject({ runner: first.runner });
  try {
    const cancelled = await runSlice(p.deps({ signal: ac.signal }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(cancelled.stopReason, 'cancelled');
    const head = cancelled.candidate?.head;

    const second = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const out = await resumeRun(p.deps({ runner: second.runner }));
    assert.equal(out.state, 'resumed');
    assert.equal(out.runId, 'run-1');
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.equal(out.outcome?.candidate?.head, head);
    assert.equal(second.calls.maker.length, 0);
    assert.equal(second.calls.checker.length, 1);

    const types = eventsOf(p).filter((e) => e.runId === 'run-1').map((e) => e.type);
    assert.equal(types.filter((t) => t === 'run.started').length, 1);
    assert.equal(types.filter((t) => t === 'run.cancelled').length, 1);
    assert.equal(worktreesFor(p, 1).length, 1);
    assert.equal(statusOf(p).ready.claim, 'ready_for_owner_review');
    assert.equal(p.store.inspectWriterLock().state, 'free');
    assert.equal((await resumeRun(p.deps({ runner: second.runner }))).state, 'already_finished');
  } finally { p.cleanup(); }
});
