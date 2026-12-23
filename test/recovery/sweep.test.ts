// Plan P0 #1 (from marshal-factory-v2's "kill it at every stage boundary" bar): do not rely on a hand-picked list of crash points. Run the slice once to learn
// every controller boundary it crosses, and how many times, then kill a real process at EACH crossing, resume, and require one coherent end. A boundary added
// to the controller later is swept automatically; a boundary that disappears fails the baseline check below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resumeRun } from '../../src/recovery/index.ts';
import { makeIdSource, runSlice } from '../../src/controller/index.ts';
import { coherence, crashChild, eventsOf, finishingRunner, makeRecoveryProject, statusOf, worktreesFor } from './faults.ts';
import { RUN_ID } from './fixtures.ts';

/** Every boundary a clean run crosses, in order, one entry per crossing. */
async function crossings(): Promise<string[]> {
  const p = makeRecoveryProject();
  try {
    const seen: string[] = [];
    const r = finishingRunner();
    await runSlice(p.deps({ runner: r.runner, ids: makeIdSource('b'), hooks: { boundary: (name) => { seen.push(name); } } }), { sliceId: 'S1', runId: RUN_ID });
    return seen;
  } finally { p.cleanup(); }
}

test('baseline: a clean run crosses the boundaries the hand-written fault tests name (a vanished boundary would silently shrink the sweep)', async () => {
  const names = new Set(await crossings());
  for (const n of ['workspace.intended', 'workspace.created', 'candidate.committed', 'check.receipt:unit', 'check.receipt:lint', 'checker.result', 'packet.writing', 'packet.written']) assert.ok(names.has(n), `missing boundary ${n}`);
});

test('killed at every boundary crossing of a clean run: resume ends coherent, ready, with one candidate, no duplicate effect and nothing appended by a repeat resume', async () => {
  const all = await crossings();
  const count = new Map<string, number>();
  const points = all.map((name) => { const nth = (count.get(name) ?? 0) + 1; count.set(name, nth); return { name, nth }; });
  assert.ok(points.length >= 8, `${points.length} crossings`);
  const failures: string[] = [];
  for (const { name, nth } of points) {
    const p = makeRecoveryProject();
    const label = `${name}#${nth}`;
    try {
      crashChild(p, { crashAt: name, crashNth: nth });
      const r = finishingRunner();
      const deps = () => p.deps({ runner: r.runner, ids: makeIdSource('r') });
      await resumeRun(deps());
      const settled = eventsOf(p).length;
      const again = await resumeRun(deps());
      const ev = eventsOf(p);
      const c = coherence(p);
      const types = ev.filter((e) => e.runId === RUN_ID).map((e) => e.type);
      const s = statusOf(p);
      const problems: string[] = [];
      if (again.state !== 'already_finished') problems.push(`second resume was ${again.state}`);
      if (ev.length !== settled) problems.push('a repeat resume appended events');
      if (s.ready.claim !== 'ready_for_owner_review') problems.push(`claim ${String(s.ready.claim)}`);
      if (c.heads.length !== 1) problems.push(`${c.heads.length} candidate heads`);
      if (new Set(c.confirmedKeys).size !== c.confirmedKeys.length) problems.push('a duplicate effect.confirmed key');
      if (!c.seqGapFree) problems.push('the log has a gap');
      if (types.filter((t) => t === 'run.started').length !== 1) problems.push('run.started is not exactly once');
      if (types.filter((t) => t === 'run.finished').length !== 1) problems.push('run.finished is not exactly once');
      if (p.store.inspectWriterLock().state !== 'free') problems.push('the writer lock is held');
      if (worktreesFor(p, 1).length > 1) problems.push('more than one worktree for the attempt');
      if (problems.length > 0) failures.push(`${label}: ${problems.join('; ')}`);
    } catch (e) {
      failures.push(`${label}: ${(e as Error).message.split('\n')[0]}`);
    } finally { p.cleanup(); }
  }
  assert.deepEqual(failures, []);
});
