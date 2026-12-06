// Gate 3 / AF-023 / AF-024 / NFR-04: kill a real process at each effect boundary, resume (three times), and require
// one coherent state: one worktree, one candidate head, no duplicate confirmation, a gap-free log, a status that
// never shows a stale green, a defined end and a free lock.
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { resumeRun } from '../../src/recovery/index.ts';
import type { ResumeOutcome } from '../../src/recovery/index.ts';
import { makeIdSource, workspaceDirFor } from '../../src/controller/index.ts';
import { writeIn } from '../controller/harness.ts';
import type { Project } from '../controller/harness.ts';
import { coherence, crashChild, eventsOf, finishingRunner, makeRecoveryProject, statusOf, worktreesFor } from './faults.ts';
import type { Crash } from './faults.ts';
import { RUN_ID } from './fixtures.ts';

/** Resume the dead run, then resume twice more; the later calls must change nothing. */
async function recover(p: Project): Promise<{ first: ResumeOutcome; maker: number; checker: number }> {
  const r = finishingRunner();
  const deps = () => p.deps({ runner: r.runner, ids: makeIdSource('r') });
  const first = await resumeRun(deps());
  const afterFirst = eventsOf(p).length;
  const second = await resumeRun(deps());
  const third = await resumeRun(deps());
  assert.equal(second.state, 'already_finished');
  assert.equal(third.state, 'already_finished');
  assert.equal(eventsOf(p).length, afterFirst, 'repeat resume must append nothing');
  return { first, maker: r.calls.maker.length, checker: r.calls.checker.length };
}

function assertCoherentEnd(p: Project, out: ResumeOutcome): void {
  assert.equal(out.state, 'resumed');
  assert.equal(out.runId, RUN_ID);
  assert.equal(out.outcome?.label, 'ready_for_owner_review');
  const c = coherence(p);
  assert.equal(c.heads.length, 1, 'exactly one candidate head');
  assert.equal(new Set(c.confirmedKeys).size, c.confirmedKeys.length, 'no duplicate effect.confirmed per key');
  assert.equal(c.seqGapFree, true);
  assert.deepEqual(out.candidate, { head: c.heads[0], preserved: false, invalidated: false });
  assert.equal(worktreesFor(p, 1).length, 1, 'exactly one worktree for the attempt');
  const types = eventsOf(p).filter((e) => e.runId === RUN_ID).map((e) => e.type);
  assert.equal(types.filter((t) => t === 'run.started').length, 1);
  assert.equal(types.filter((t) => t === 'run.finished').length, 1);
  assert.equal(p.store.inspectWriterLock().state, 'free');
  const s = statusOf(p);
  assert.equal(s.ready.claim, 'ready_for_owner_review');
  assert.deepEqual(s.blocked, []);
  assert.equal(s.candidate.head, c.heads[0]);
}

async function faultScenario(crash: Crash, extra: (p: Project, out: ResumeOutcome, calls: { maker: number; checker: number }) => void | Promise<void>, before?: (p: Project) => void): Promise<void> {
  const p = makeRecoveryProject();
  try {
    crashChild(p, crash);
    assert.notEqual(statusOf(p).ready.claim, 'ready_for_owner_review', 'a dead run must not look green');
    before?.(p);
    const { first, maker, checker } = await recover(p);
    assertCoherentEnd(p, first);
    await extra(p, first, { maker, checker });
  } finally { p.cleanup(); }
}

test('(a) killed after effect.intended workspace.create, before the worktree exists: re-created once under the same key', async () => {
  await faultScenario({ crashAt: 'workspace.intended' }, (p, out, calls) => {
    assert.deepEqual(out.reconciled.map((r) => [r.idempotencyKey, r.kind, r.action]), [['run-1:1:workspace', 'workspace.create', 'retry_safe']]);
    assert.equal(calls.maker, 1);
    const intents = eventsOf(p).filter((e) => e.type === 'effect.intended' && e.data['kind'] === 'workspace.create');
    assert.equal(intents.length, 1);
  }, (p) => {
    assert.deepEqual(statusOf(p).blocked.map((b) => b.key), ['run-1:1:workspace']);
  });
});

test('(b) killed after the worktree was created but before effect.confirmed: the live worktree is confirmed, not re-created', async () => {
  await faultScenario({ crashAt: 'workspace.created' }, (p, out, calls) => {
    assert.deepEqual(out.reconciled.map((r) => [r.idempotencyKey, r.kind, r.action]), [['run-1:1:workspace', 'workspace.create', 'confirmed']]);
    const confirmed = eventsOf(p).filter((e) => e.type === 'effect.confirmed' && e.idempotencyKey === 'run-1:1:workspace');
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0]?.data['reconciled'], true);
    assert.equal(confirmed[0]?.data['head'], p.repo.base);
    assert.equal(calls.maker, 1);
  }, (p) => {
    assert.deepEqual(statusOf(p).blocked.map((b) => b.key), ['run-1:1:workspace']);
  });
});

test('(c) killed after the maker returned and the candidate was committed, before candidate.captured: the work is captured, the maker is not run again', async () => {
  await faultScenario({ crashAt: 'candidate.committed' }, (p, out, calls) => {
    assert.equal(calls.maker, 0);
    assert.equal(calls.checker, 1);
    const invoked = eventsOf(p).filter((e) => e.type === 'role.invoked' && e.data['role'] === 'maker');
    assert.equal(invoked.length, 1);
    assert.equal(out.outcome?.candidate?.head, coherence(p).heads[0]);
    assert.deepEqual(out.reconciled, []);
  }, (p) => {
    assert.equal(statusOf(p).candidate.state, 'none');
  });
});

test('(d) killed after the first check.receipt: the recorded receipt is reused and only the missing check runs', async () => {
  await faultScenario({ crashAt: 'check.receipt:unit' }, (p, out, calls) => {
    assert.equal(calls.maker, 0);
    assert.equal(calls.checker, 1);
    const receipts = eventsOf(p).filter((e) => e.type === 'check.receipt').map((e) => e.data['checkId']);
    assert.deepEqual(receipts, ['unit', 'lint']);
    assert.deepEqual(out.outcome?.receipts.map((r) => [r.checkId, r.state]), [['unit', 'pass'], ['lint', 'pass']]);
    assert.equal(statusOf(p).checks.every((c) => c.state === 'pass'), true);
  }, (p) => {
    const s = statusOf(p);
    assert.deepEqual(s.checks.map((c) => [c.id, c.state]), [['unit', 'pass'], ['lint', 'planned']]);
  });
});

test('(e) killed after the checker result, before slice.label: the verdict on record is judged, the checker is not run again', async () => {
  await faultScenario({ crashAt: 'checker.result' }, (p, out, calls) => {
    assert.equal(calls.maker, 0);
    assert.equal(calls.checker, 0);
    const verdicts = eventsOf(p).filter((e) => e.type === 'checker.result');
    assert.equal(verdicts.length, 1);
    const labels = eventsOf(p).filter((e) => e.type === 'slice.label').map((e) => e.data['label']);
    assert.deepEqual(labels, ['ready_for_owner_review']);
    assert.equal(out.outcome?.checkerResult?.verdict, 'pass');
  }, (p) => {
    assert.equal(statusOf(p).checker.state, 'pass');
    assert.equal(statusOf(p).slices.current?.label, 'in_progress');
  });
});

test('(f) killed mid packet write, leaving a partial file: the packet is rewritten whole under the same key and verifies against its manifest', async () => {
  await faultScenario({ crashAt: 'packet.writing', partialPacket: true }, (p, out) => {
    assert.deepEqual(out.reconciled.map((r) => [r.idempotencyKey.replace(/:[0-9a-f]{7}$/, ':<head7>'), r.kind, r.action]), [['run-1:packet.write:<head7>', 'packet.write', 'rewrite']]);
    const dir = out.outcome?.packet?.dir ?? '';
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: { path: string; digest: string }[] };
    assert.deepEqual(manifest.files.map((f) => f.path), ['proof-packet.md', 'proof-packet.json']);
    for (const f of manifest.files) assert.equal(createHash('sha256').update(readFileSync(join(dir, f.path))).digest('hex'), f.digest);
    assert.deepEqual(eventsOf(p).filter((e) => e.type === 'effect.intended' && e.data['kind'] === 'packet.write').length, 1);
    assert.deepEqual(eventsOf(p).filter((e) => e.type === 'packet.generated').length, 1);
  }, (p) => {
    assert.equal(statusOf(p).blocked.length, 1);
  });
});

test('(f2) killed after the packet was written whole but before it was announced or confirmed: it is confirmed from disk and not written twice', async () => {
  await faultScenario({ crashAt: 'packet.written' }, (p, out) => {
    assert.deepEqual(out.reconciled.map((r) => [r.kind, r.action]), [['packet.write', 'confirmed']]);
    const confirmed = eventsOf(p).filter((e) => e.type === 'effect.confirmed' && e.data['reconciled'] === true);
    assert.equal(confirmed.length, 1);
    assert.equal(eventsOf(p).filter((e) => e.type === 'packet.generated').length, 1);
    assert.equal(out.outcome?.packet?.files.length, 3);
    assert.equal(out.outcome?.fiveLineReport.length, 5);
  });
});

test('(g) killed with half an event line on disk: the torn tail is discarded, the log stays gap-free and the run still completes', async () => {
  await faultScenario({ crashAt: 'check.receipt:unit', tornLog: true }, (p) => {
    const raw = readFileSync(join(p.stateDir, 'events.jsonl'), 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    assert.equal(raw.includes('"seq":9999'), false);
    assert.deepEqual(eventsOf(p).filter((e) => e.type === 'check.receipt').map((e) => e.data['checkId']), ['unit', 'lint']);
  }, (p) => {
    assert.equal(readFileSync(join(p.stateDir, 'events.jsonl'), 'utf8').endsWith('"type":"no'), true);
    assert.deepEqual(statusOf(p).checks.map((c) => c.state), ['pass', 'planned']);
  });
});

test('(h) a directory squats on the workspace path but is not a registered worktree: it is removed and the worktree is created once under the same key', async () => {
  await faultScenario({ crashAt: 'workspace.intended' }, (p, out) => {
    assert.deepEqual(out.reconciled.map((r) => [r.kind, r.action]), [['workspace.create', 'recreate']]);
    assert.equal(existsSync(join(workspaceDirFor(p.stateDir, 'run-1', 1), 'junk.txt')), false);
  }, (p) => {
    writeIn(workspaceDirFor(p.stateDir, 'run-1', 1), 'junk.txt', 'left by a killed git worktree add\n');
  });
});

test('(i) the worktree was confirmed in the log but its directory is gone and git still lists it: pruned and created again, never listed twice', async () => {
  await faultScenario({ crashAt: 'workspace.created' }, (p, out) => {
    assert.deepEqual(out.reconciled.map((r) => [r.kind, r.action]), [['workspace.create', 'retry_safe']]);
  }, (p) => {
    rmSync(workspaceDirFor(p.stateDir, 'run-1', 1), { recursive: true, force: true });
  });
});
