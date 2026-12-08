// D1a/D1b: required checks see exactly the committed bytes of the candidate head, never the maker's worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { runSlice } from '../../src/controller/index.ts';
import { pristineDirFor } from '../../src/controller/pristine.ts';
import { basePolicy, checkerPasses, GOOD_FILES, git, makeProject, makerWrites, nodeCheck, roles, writeIn } from './harness.ts';

test('a file the maker git-ignored is absent for the check: the check fails and the slice is not ready', async () => {
  const r = roles({ maker: makerWrites({ 'src/feature/.gitignore': 'done.txt\n', 'src/feature/done.txt': 'done\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.equal(out.receipts[0]?.state, 'fail');
    assert.match(out.receipts[0]?.outputExcerpt ?? '', /ENOENT/);
    assert.equal(r.calls.checker.length, 0, 'the checker never reviews a candidate whose check failed');
  } finally { p.cleanup(); }
});

test('an untracked or ignored file in the maker worktree does not leak into the check, and the export is gone afterwards', async () => {
  // The committed candidate has done.txt; a stray ignored file would make a check that reads it pass only in the worktree.
  const probe = "const fs=require('fs'); if(fs.existsSync('stray.txt')){console.error('stray.txt leaked');process.exit(1)}";
  const policy = basePolicy({ checks: [nodeCheck('unit', probe)] });
  const maker = makerWrites(GOOD_FILES, { after: (dir) => writeIn(dir, 'stray.txt', 'ignored, uncommitted\n') });
  const r = roles({ maker, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy, files: { '.gitignore': 'stray.txt\n' } });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review', out.reasons.join(' / '));
    assert.equal(out.receipts[0]?.materializedHead, out.candidate?.head);
    assert.equal(existsSync(pristineDirFor(p.stateDir, 'run-1', 1)), false);
    assert.doesNotMatch(git(p.repo.root, 'worktree', 'list'), /-head\b/);
  } finally { p.cleanup(); }
});

test('a receipt that ran on a materialization of another head is not evidence for this head', async () => {
  const { evaluateReadiness } = await import('../../src/readiness/index.ts');
  const { baseMap, baseSlice, basePolicy: bp } = await import('./harness.ts');
  const { digestOf } = await import('../../src/domain/digest.ts');
  const policy = bp();
  const head = 'a'.repeat(40);
  const receipt = (materializedHead: string | undefined) => ({
    id: 'r', checkId: 'unit', definitionDigest: digestOf(policy.checks[0]), candidateHead: head, ...(materializedHead ? { materializedHead } : {}), state: 'pass' as const,
    exitCode: 0, durationMs: 1, environment: { platform: 'x', node: 'x', cwd: '/x' }, startedAt: '2026-12-06T10:00:00.000Z', outputDigest: 'd', outputExcerpt: '',
  });
  const input = (rc: ReturnType<typeof receipt>) => ({
    slice: baseSlice(), map: baseMap(), policy, candidate: { sliceId: 'S1', attempt: 1, base: 'b'.repeat(40), head, changedPaths: ['src/feature/done.txt'], capturedAt: '2026-12-06T10:00:00.000Z' },
    currentHead: head, receipts: [rc], checkerResult: { candidateHead: head, contextId: 'c', verdict: 'pass' as const, findings: [] },
    makerContextIds: ['m'], guardFlagged: false, guardReviewed: false, scopeViolations: [], openGates: [], now: '2026-12-06T10:00:01.000Z',
  });
  assert.equal(evaluateReadiness(input(receipt(head))).state, 'ready_for_owner_review');
  const wrong = evaluateReadiness(input(receipt('c'.repeat(40))));
  assert.equal(wrong.state, 'not_ready');
  assert.equal(wrong.checkStates['unit'], 'stale');
});
