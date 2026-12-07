import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { baseMap, basePolicy, baseSlice, GOOD_FILES, makeProject, makerWrites, nodeCheck, roles, UNIT_SCRIPT, checkerPasses } from './harness.ts';

test('required checks run in a pristine export of the exact candidate head and are recorded as receipts', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.receipts.length, 1);
    const rc = out.receipts[0]!;
    assert.equal(rc.checkId, 'unit');
    assert.equal(rc.state, 'pass');
    assert.equal(rc.candidateHead, out.candidate?.head);
    assert.equal(rc.exitCode, 0);
    assert.ok(rc.environment.cwd.endsWith('run-1-1-head'), rc.environment.cwd); // not the maker's worktree `run-1-1`
    assert.equal(rc.materializedHead, out.candidate?.head);
    const events = p.store.readRun('run-1');
    assert.ok(events.ok);
    const logged = events.value.filter((e) => e.type === 'check.receipt');
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0]?.data, { ...rc });
  } finally { p.cleanup(); }
});

test('a failing check is a fail receipt with its cause and the output excerpt', async () => {
  const r = roles({ maker: makerWrites({ 'src/feature/done.txt': 'nope\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.receipts[0]?.state, 'fail');
    assert.equal(out.receipts[0]?.cause, 'exit_nonzero');
    assert.match(out.receipts[0]?.outputExcerpt ?? '', /expected done, got nope/);
  } finally { p.cleanup(); }
});

test('only owner-configured checks run: a check the slice does not name is never executed', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const policy = basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), nodeCheck('other', 'process.exit(1)')] });
  const p = makeProject({ runner: r.runner, policy });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.deepEqual(out.receipts.map((x) => x.checkId), ['unit']);
  } finally { p.cleanup(); }
});

test('changed tests are flagged, and a weakened assertion is named, before any claim of readiness (AF-017)', async () => {
  const files = { 'test/feature/a.test.ts': "import assert from 'node:assert';\nassert.equal(compute(), 1);\n" };
  const r = roles({
    maker: makerWrites({ ...GOOD_FILES, 'test/feature/a.test.ts': "import assert from 'node:assert';\n// nothing to assert\n" }),
    checker: checkerPasses(),
  });
  const p = makeProject({ runner: r.runner, files });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.guard.flagged, true);
    assert.deepEqual(out.guard.paths, ['test/feature/a.test.ts']);
    assert.deepEqual(out.guard.weakened, ['removed assertion: assert.equal(compute(), 1);']);
  } finally { p.cleanup(); }
});

const CI_DEF = { id: 'ci', kind: 'ci' as const, command: 'ci', args: [], timeoutMs: 1000, required: true };
const ciPolicy = () => basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), CI_DEF], maxAttempts: 1 });
const ciMap = () => baseMap({ slices: [baseSlice({ checkIds: ['unit', 'ci'] })] });
const done = (head: string, over: Record<string, unknown> = {}) => ({
  provider: 'stub-ci', headSha: head, status: 'completed', conclusion: 'success', completedAt: '2026-12-06T09:59:00.000Z', ...over,
});

test('a CI result passes only when completed, successful and for exactly the candidate head', async () => {
  const cases: Array<[string, (head: string) => unknown, string | undefined, string]> = [
    ['success', (h) => done(h), undefined, 'pass'],
    ['pending', (h) => done(h, { status: 'in_progress' }), 'ci_pending', 'blocked'],
    ['wrong sha', () => done('9'.repeat(40)), 'ci_wrong_revision', 'blocked'],
    ['unreachable', () => ({ error: 'timeout' }), 'ci_unreachable', 'blocked'],
    ['failure', (h) => done(h, { conclusion: 'failure' }), 'exit_nonzero', 'fail'],
  ];
  for (const [name, raw, cause, state] of cases) {
    const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner, policy: ciPolicy(), map: ciMap() });
    try {
      const ci = { name: 'stub-ci', result: async (head: string) => raw(head) };
      const out = await runSlice(p.deps({ ci }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'ci');
      assert.equal(rc?.state, state, name);
      assert.equal(rc?.cause, cause, name);
      assert.equal(rc?.candidateHead, out.candidate?.head, name);
      assert.equal(out.readiness.state === 'ready_for_owner_review', state === 'pass', name);
    } finally { p.cleanup(); }
  }
});

test('a required CI check with no CI provider is blocked, never green', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: ciPolicy(), map: ciMap() });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.receipts.find((x) => x.checkId === 'ci')?.state, 'blocked');
    assert.notEqual(out.readiness.state, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});

// AF-022: the recipe binds the CI check to a provider, a workflow and a maximum age; the controller enforces them.
const BOUND_CI = { ...CI_DEF, ci: { provider: 'stub-ci', workflow: 'build.yml', maxAgeMs: 10 * 60 * 1000 } };

async function runWithBoundCi(raw: (head: string) => unknown, def = BOUND_CI) {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), def], maxAttempts: 1 }), map: ciMap() });
  try {
    const ci = { name: 'stub-ci', result: async (head: string) => raw(head) };
    const out = await runSlice(p.deps({ ci }), { sliceId: 'S1', runId: 'run-1' });
    return { receipt: out.receipts.find((x) => x.checkId === 'ci'), ready: out.readiness.state === 'ready_for_owner_review' };
  } finally { p.cleanup(); }
}

test('AF-022: a CI result from another workflow than the one configured is blocked ci_identity_mismatch and never ready', async () => {
  const wrong = await runWithBoundCi((h) => done(h, { workflow: 'deploy.yml' }));
  assert.equal(wrong.receipt?.state, 'blocked');
  assert.equal(wrong.receipt?.cause, 'ci_identity_mismatch');
  assert.equal(wrong.ready, false);
  const missing = await runWithBoundCi((h) => done(h));
  assert.equal(missing.receipt?.cause, 'ci_identity_mismatch', 'a result that names no workflow cannot satisfy a configured workflow');
  const right = await runWithBoundCi((h) => done(h, { workflow: 'build.yml' }));
  assert.equal(right.receipt?.state, 'pass');
  assert.equal(right.ready, true);
});

test('AF-022: a CI pass older than the configured maxAgeMs is blocked ci_stale, even though it is far younger than the 24h default', async () => {
  const old = await runWithBoundCi((h) => done(h, { workflow: 'build.yml', completedAt: '2026-12-06T09:30:00.000Z' }));
  assert.equal(old.receipt?.state, 'blocked');
  assert.equal(old.receipt?.cause, 'ci_stale');
  assert.equal(old.ready, false);
  const fresh = await runWithBoundCi((h) => done(h, { workflow: 'build.yml', completedAt: '2026-12-06T09:55:00.000Z' }));
  assert.equal(fresh.receipt?.state, 'pass');
});

test('AF-022: without a ci block the default 24h age still applies and any workflow is accepted', async () => {
  const day = await runWithBoundCi((h) => done(h, { workflow: 'anything.yml', completedAt: '2026-12-05T09:00:00.000Z' }), CI_DEF as typeof BOUND_CI);
  assert.equal(day.receipt?.cause, 'ci_stale');
  const ok = await runWithBoundCi((h) => done(h, { workflow: 'anything.yml' }), CI_DEF as typeof BOUND_CI);
  assert.equal(ok.receipt?.state, 'pass');
});

test('AF-022: a result from another provider than the configured one is blocked ci_identity_mismatch', async () => {
  const r = await runWithBoundCi((h) => done(h, { workflow: 'build.yml', provider: 'rogue-ci' }));
  assert.equal(r.receipt?.cause, 'ci_identity_mismatch');
});
