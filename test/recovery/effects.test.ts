import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectRun, resumeRun } from '../../src/recovery/index.ts';
import type { ProviderProbe } from '../../src/recovery/index.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from '../controller/harness.ts';
import type { Project } from '../controller/harness.ts';
import { eventsOf, statusOf } from './faults.ts';

const PUSH = { runId: 'run-1', sliceId: 'S1', kind: 'push', target: 'refs/heads/arcfactory/S1', idempotencyKey: 'run-1:push:S1' };

function crashedWithPush(p: Project): void {
  p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: {} });
  assert.ok(p.store.intend(PUSH).ok);
}

const answers = (push: 'present' | 'absent' | 'unknown', pr: 'present' | 'absent' | 'unknown' = 'unknown'): ProviderProbe & { asked: string[] } => {
  const asked: string[] = [];
  return { asked, pushedRef: (ref) => { asked.push(`push ${ref}`); return push; }, prExists: (key) => { asked.push(`pr ${key}`); return pr; } };
};

test('a push that cannot be read back stays blocked: marked unknown, never replayed, with the exact reconcile instruction queued for the owner', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    crashedWithPush(p);
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'blocked');
    assert.deepEqual(out.reconciled.map((e) => [e.idempotencyKey, e.kind, e.action]), [['run-1:push:S1', 'push', 'blocked']]);
    const expected = 'Verify on the remote whether refs/heads/arcfactory/S1 was pushed (git ls-remote origin refs/heads/arcfactory/S1). If it is there, run "arcfactory resume" again with a provider probe that can read it back; if it is not, nothing was pushed. Resume never repeats a push (effect key run-1:push:S1).';
    assert.deepEqual(out.blockers.map((b) => [b.kind, b.stage, b.workChanged, b.key, b.instruction]), [['effect_unknown', 'push', true, 'run-1:push:S1', expected]]);
    assert.equal(out.safeNextAction, expected);
    assert.equal(r.calls.maker.length, 0);

    const events = eventsOf(p);
    assert.equal(events.filter((e) => e.type === 'effect.unknown').length, 1);
    assert.deepEqual(events.filter((e) => e.type === 'decision.queued').map((e) => [e.data['id'], e.data['question'], e.data['owner']]), [['reconcile:run-1:push:S1', expected, 'richard']]);
    assert.equal(events.filter((e) => e.type === 'run.finished').length, 0);
    assert.equal(p.store.inspectWriterLock().state, 'free');
    const s = statusOf(p);
    assert.deepEqual(s.blocked.map((b) => b.key), ['run-1:push:S1']);
    assert.deepEqual(s.waiting.map((w) => w.id), ['reconcile:run-1:push:S1']);
  } finally { p.cleanup(); }
});

test('resuming a blocked run again changes nothing: no second unknown, no second decision, still blocked', async () => {
  const p = makeProject();
  try {
    crashedWithPush(p);
    const first = await resumeRun(p.deps());
    const kinds = (): string[] => eventsOf(p).map((e) => e.type).filter((t) => t.startsWith('effect.') || t === 'decision.queued' || t === 'run.finished');
    const before = kinds();
    const again = await resumeRun(p.deps());
    const third = await resumeRun(p.deps());
    assert.deepEqual([first.state, again.state, third.state], ['blocked', 'blocked', 'blocked']);
    assert.deepEqual(kinds(), before);
    assert.equal(again.safeNextAction, first.safeNextAction);
  } finally { p.cleanup(); }
});

test('a provider probe that sees the push confirms it from readback and the run continues without pushing again', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    crashedWithPush(p);
    const probe = answers('present');
    const out = await resumeRun(p.deps({ ids: makeIdSource('r') }), { probe });
    assert.equal(out.state, 'resumed');
    assert.deepEqual(probe.asked, ['push refs/heads/arcfactory/S1']);
    assert.deepEqual(out.reconciled.map((e) => e.action), ['confirmed']);
    const confirmed = eventsOf(p).filter((e) => e.type === 'effect.confirmed' && e.idempotencyKey === 'run-1:push:S1');
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0]?.data['reconciled'], true);
    assert.equal(confirmed[0]?.data['observed'], 'provider readback: ref present');
    assert.equal(eventsOf(p).filter((e) => e.type === 'effect.intended' && e.data['kind'] === 'push').length, 1);
  } finally { p.cleanup(); }
});

test('a probe that proves the push never happened marks it retry-safe under the same key and does not block', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    crashedWithPush(p);
    const out = await resumeRun(p.deps({ ids: makeIdSource('r') }), { probe: answers('absent') });
    assert.equal(out.state, 'resumed');
    assert.deepEqual(out.reconciled.map((e) => [e.action, e.idempotencyKey]), [['retry_safe', 'run-1:push:S1']]);
    assert.equal(eventsOf(p).filter((e) => e.type === 'effect.unknown').length, 0);
  } finally { p.cleanup(); }
});

test('a PR effect is read back through prExists with its idempotency key; an unknown kind is blocked, never guessed', async () => {
  const p = makeProject();
  try {
    p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: {} });
    assert.ok(p.store.intend({ runId: 'run-1', sliceId: 'S1', kind: 'pr.open', target: 'branch:arcfactory/S1', idempotencyKey: 'run-1:pr:S1' }).ok);
    assert.ok(p.store.intend({ runId: 'run-1', sliceId: 'S1', kind: 'tag.create', target: 'v1', idempotencyKey: 'run-1:tag:S1' }).ok);
    const probe = answers('unknown', 'present');
    const report = await inspectRun(p.deps(), { probe });
    assert.deepEqual(report.reconciled.map((e) => [e.kind, e.action]), [['pr.open', 'confirmed'], ['tag.create', 'blocked']]);
    assert.deepEqual(probe.asked, ['pr run-1:pr:S1']);
    assert.equal(report.state, 'blocked');
    assert.equal(eventsOf(p).filter((e) => e.type === 'effect.confirmed' || e.type === 'effect.unknown').length, 0, 'inspect never writes');
  } finally { p.cleanup(); }
});
