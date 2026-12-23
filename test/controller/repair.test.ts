import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { basePolicy, briefOf, checkerFinds, checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from './harness.ts';
import type { Step } from './harness.ts';

/** A maker whose every attempt is a different, in-scope change. */
const distinct = (files: Record<string, string> = GOOD_FILES): Step => (inv) =>
  makerWrites({ ...files, [`src/feature/n-${inv.invocationId}.txt`]: 'x\n' })(inv);

test('a checker finding goes back to the maker on a new candidate; earlier receipts are stale; the repair can reach ready (AF-020)', async () => {
  const r = roles({ maker: [distinct(), distinct()], checker: [checkerFinds('leaks the excerpt'), checkerPasses()] });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.attempts, 2);
    assert.equal(out.label, 'ready_for_owner_review');
    assert.equal(r.calls.maker.length, 2);
    const repairBrief = briefOf(r.calls.maker[1]!);
    assert.equal(repairBrief['repair'].findings.length, 1);
    assert.equal(repairBrief['repair'].repairKind, 'changes');
    assert.equal((p.store.readRun('run-1') as { ok: true; value: Array<{ type: string; data: Record<string, unknown> }> }).value.find((e) => e.type === 'repair.requested')?.data['kind'], 'changes');
    assert.equal(repairBrief['repair'].findings[0].assertion, 'assert leaks the excerpt');
    assert.equal(repairBrief['repair'].findings[0].reproduction, 'node probe.js');
    assert.equal(briefOf(r.calls.maker[0]!)['repair'], undefined);
    assert.equal(r.calls.maker[1]!.inputRevision, p.repo.base);

    const heads = out.receipts.map((x) => x.candidateHead);
    assert.equal(heads.length, 2);
    assert.notEqual(heads[0], heads[1]);
    assert.equal(heads[1], out.candidate?.head);
    assert.equal(out.candidate?.attempt, 2);
    assert.equal(out.checkerResult?.verdict, 'pass');
    assert.equal(out.checkerResult?.candidateHead, out.candidate?.head);
    assert.deepEqual(out.findings, []);

    const types = p.types('run-1').filter((t) => ['repair.requested', 'candidate.invalidated', 'slice.label'].includes(t));
    assert.deepEqual(types, ['slice.label', 'repair.requested', 'candidate.invalidated', 'slice.label']);
    const pending = p.store.pendingEffects();
    assert.ok(pending.ok && pending.value.length === 0);
  } finally { p.cleanup(); }
});

test('a failing required check becomes a reproducible finding for the maker without spending a checker', async () => {
  const r = roles({ maker: [distinct({ 'src/feature/done.txt': 'nope\n' }), distinct()], checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    assert.equal(r.calls.checker.length, 1);
    const finding = briefOf(r.calls.maker[1]!)['repair'].findings[0];
    assert.equal(finding.id, 'check-unit');
    assert.equal(briefOf(r.calls.maker[1]!)['repair'].repairKind, 'ci_fix');
    assert.equal(finding.severity, 'blocker');
    assert.match(finding.assertion, /expected done, got nope/);
    assert.match(finding.reproduction, /-e /);
    assert.deepEqual(out.receipts.map((x) => x.state), ['fail', 'pass']);
  } finally { p.cleanup(); }
});

test('three attempts stop before a fourth maker call and the finding is preserved (AF-020)', async () => {
  const r = roles({ maker: distinct(), checker: (inv) => checkerFinds('still leaks', { }) (inv) });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 3, maxRepeatedFindings: 10 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.maker.length, 3);
    assert.equal(out.attempts, 3);
    assert.equal(out.stopReason, 'max_attempts');
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.deepEqual(out.findings.map((f) => f.summary), ['still leaks']);
    assert.equal(out.checkerResult?.findings[0]?.summary, 'still leaks');
    assert.equal(out.candidate?.attempt, 3);
  } finally { p.cleanup(); }
});

test('the same finding twice stops the loop at the repeated-finding cap', async () => {
  const r = roles({ maker: distinct(), checker: checkerFinds('same bug') });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 6, maxRepeatedFindings: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.maker.length, 2);
    assert.equal(out.stopReason, 'repeated_finding');
    assert.deepEqual(out.findings.map((f) => f.summary), ['same bug']);
  } finally { p.cleanup(); }
});

test('the injected clock enforces the slice wall clock: no further maker call after it elapses', async () => {
  const p = makeProject({ policy: basePolicy({ sliceWallClockMs: 60_000, maxAttempts: 5 }) });
  const r = roles({ maker: (inv) => { p.clock.advance(61_000); return distinct()(inv); }, checker: checkerFinds('slow bug') });
  try {
    const out = await runSlice(p.deps({ runner: r.runner }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.maker.length, 1);
    assert.equal(out.stopReason, 'wall_clock');
    assert.deepEqual(out.findings.map((f) => f.summary), ['slow bug']);
  } finally { p.cleanup(); }
});

const USAGE = { requests: 3, inputTokens: 1000, outputTokens: 200, estimatedUsd: 0.6, source: 'proxy' as const };
const spending: Step = (inv) => ({ ...(distinct()(inv) as object), usage: USAGE }) as never;
const checkerSpending = (summary: string): Step => (inv) => ({ ...(checkerFinds(summary)(inv) as object), usage: { ...USAGE, estimatedUsd: 0 } }) as never;

test('maxSpendUsd stops the run before the next maker call and says so; the spend is recorded per call', async () => {
  const r = roles({ maker: spending, checker: checkerSpending('bug that needs another try') });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 6, maxRepeatedFindings: 6, maxSpendUsd: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.maker.length, 2, 'USD 0.6 after the first call is under the cap; USD 1.2 after the second reaches it');
    assert.equal(out.stopReason, 'blocked');
    assert.match(out.reasons.join(' '), /reached your cap of USD 1 \(maxSpendUsd\)/);
    const events = (p.store.readRun('run-1') as { ok: true; value: Array<{ type: string; data: Record<string, unknown> }> }).value;
    assert.equal(events.filter((e) => e.type === 'role.usage' && e.data['role'] === 'maker').length, 2);
    assert.ok(events.some((e) => e.type === 'note' && e.data['kind'] === 'spend_cap_reached'));
  } finally { p.cleanup(); }
});

test('without maxSpendUsd the same run is not capped by spend', async () => {
  const r = roles({ maker: spending, checker: checkerFinds('bug that needs another try') });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 3, maxRepeatedFindings: 6 }) });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.maker.length, 3);
  } finally { p.cleanup(); }
});

test('a cap with a runner that reports no spend stops the run and says the spend cannot be measured', async () => {
  const r = roles({ maker: distinct(), checker: checkerFinds('bug that needs another try') });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 6, maxRepeatedFindings: 6, maxSpendUsd: 5 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.maker.length, 1, 'the first attempt cannot be refused; the second never starts');
    assert.equal(out.stopReason, 'blocked');
    assert.match(out.reasons.join(' '), /maxSpendUsd is set \(USD 5\) but the run's spend cannot be measured/);
  } finally { p.cleanup(); }
});

test('a proxy meter marked incomplete counts as unmeasured, and an unreadable run log does too', async () => {
  const { checkSpend } = await import('../../src/controller/spend.ts');
  const ev = (type: string, data: Record<string, unknown>) => ({ type, data });
  const st = (events: unknown[] | null) => ({ runId: 'r', store: { readRun: () => (events ? { ok: true, value: events } : { ok: false, errors: ['x'] }) } }) as never;
  assert.equal(checkSpend(st(null), 1).kind, 'unmeasured');
  assert.equal(checkSpend(st([ev('role.result', { invocationId: 'a' }), ev('role.usage', { invocationId: 'a', estimatedUsd: 0.1, incomplete: true })]), 1).kind, 'unmeasured');
  assert.equal(checkSpend(st([ev('role.result', { invocationId: 'a' }), ev('role.usage', { invocationId: 'a', estimatedUsd: 0.1 })]), 1).kind, 'ok');
  assert.equal(checkSpend(st([ev('role.result', { invocationId: 'a' }), ev('role.usage', { invocationId: 'a', estimatedUsd: 1.5 })]), 1).kind, 'reached');
});
