import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSlice } from '../../src/controller/index.ts';
import { REASONS } from '../../src/readiness/index.ts';
import { briefOf, checkerPasses, git, GOOD_FILES, makeProject, makerWrites, resultFor, roles, writeIn } from './harness.ts';

test('after green checks a fresh read-only checker reviews the exact candidate and the slice becomes ready for owner review', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.checker.length, 1);
    const inv = r.calls.checker[0]!;
    assert.equal(inv.role, 'checker');
    assert.equal(inv.inputRevision, out.candidate?.head);
    assert.deepEqual(inv.allowedTools, ['Read', 'Grep', 'Glob']);
    assert.deepEqual(inv.policy, { allowRepoLog: false, allowPush: false, allowPr: false });
    assert.equal(readFileSync(inv.briefRef.path, 'utf8').includes('maker-ctx'), false);
    assert.equal(briefOf(inv)['readOnly'], true);

    assert.equal(out.checkerResult?.verdict, 'pass');
    assert.equal(out.checkerResult?.candidateHead, out.candidate?.head);
    assert.equal(out.checkerResult?.contextId, `checker-ctx-${inv.invocationId}`);
    assert.notEqual(out.checkerResult?.contextId, `maker-ctx-${r.calls.maker[0]!.invocationId}`);
    assert.equal(out.label, 'ready_for_owner_review');
    assert.equal(out.stopReason, 'ready');
    assert.equal(out.readiness.state, 'ready_for_owner_review');
    assert.deepEqual(out.readiness.reasons, []);

    const types = p.types('run-1').filter((t) => !t.startsWith('lock.') && t !== 'assumption.recorded');
    // effect.* pairs around the check/checker are the pristine export of the candidate head (D1) being made and removed.
    assert.deepEqual(types.slice(9, 22), ['effect.intended', 'effect.confirmed', 'check.receipt', 'pack.built', 'role.invoked', 'role.result', 'checker.result', 'effect.intended', 'effect.confirmed', 'slice.label', 'effect.intended', 'packet.generated', 'effect.confirmed']);
  } finally { p.cleanup(); }
});

test('a checker that edits or commits in the worktree invalidates the candidate and blocks the run', async () => {
  const variants: Array<[string, (dir: string) => void]> = [
    ['edit', (dir) => writeIn(dir, 'src/feature/done.txt', 'tampered\n')],
    ['commit', (dir) => { writeIn(dir, 'src/feature/extra.txt', 'x\n'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'sneaky'); }],
  ];
  for (const [name, mutate] of variants) {
    const r = roles({
      maker: makerWrites(GOOD_FILES),
      checker: (inv) => { mutate(briefOf(inv)['workspaceDir']); return resultFor(inv, { contextId: 'checker-ctx-x', findings: [] }); },
    });
    const p = makeProject({ runner: r.runner });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
      assert.equal(out.label, 'blocked', name);
      assert.equal(out.stopReason, 'blocked', name);
      assert.notEqual(out.readiness.state, 'ready_for_owner_review', name);
      assert.equal(out.checkerResult, null, name);
      assert.ok(p.types('run-1').includes('candidate.invalidated'), name);
      assert.match(out.reasons.join('\n'), /the checker changed the worktree or its head/, name);
    } finally { p.cleanup(); }
  }
});

test('a checker that reuses a maker context, or answers for another revision, does not count', async () => {
  const sameContext = roles({ maker: makerWrites(GOOD_FILES, { contextId: 'shared-ctx' }), checker: checkerPasses({ contextId: 'shared-ctx' }) });
  const wrongRevision = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => resultFor(inv, { inputRevision: 'e'.repeat(40), contextId: 'c-1' }) });
  for (const [name, r, reason] of [
    ['same context', sameContext, /checker context shared-ctx was also used by the maker/],
    ['wrong revision', wrongRevision, /checker blocked \(identity_mismatch\)/],
  ] as const) {
    const p = makeProject({ runner: r.runner });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
      assert.equal(out.label, 'blocked', name);
      assert.equal(out.checkerResult, null, name);
      assert.notEqual(out.readiness.state, 'ready_for_owner_review', name);
      assert.match(out.reasons.join('\n'), reason, name);
    } finally { p.cleanup(); }
  }
});

test('a blocked checker leaves the slice blocked and keeps its reason', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => resultFor(inv, { status: 'blocked', blockedReason: 'cannot open the worktree', contextId: 'c-1' }) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.checkerResult?.verdict, 'blocked');
    assert.equal(out.checkerResult?.blockedReason, 'cannot open the worktree');
    assert.equal(out.label, 'blocked');
  } finally { p.cleanup(); }
});

test('failing checks skip the checker and are never ready; a flagged guard stays unreviewed (AF-017/018)', async () => {
  const files = { 'test/feature/a.test.ts': 'assert.ok(1);\n' };
  const r = roles({ maker: makerWrites({ 'src/feature/done.txt': 'nope\n', 'test/feature/a.test.ts': '// edited\n' }) });
  const p = makeProject({ runner: r.runner, files, policy: undefined });
  p.policy.maxAttempts = 1;
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(r.calls.checker.length, 0);
    assert.equal(out.checkerResult, null);
    assert.equal(out.guard.flagged, true);
    assert.ok(out.readiness.reasons.includes(REASONS.GUARD_UNREVIEWED), out.readiness.reasons.join('\n'));
    assert.match(out.readiness.reasons.join('\n'), /Required check "unit" is fail/);
    assert.equal(out.label, 'in_progress');
  } finally { p.cleanup(); }
});

test('a checker that rewrites the base repository (tracked file, new branch) blocks the run and never records a verdict as evidence', async () => {
  const checker = (inv: Parameters<typeof briefOf>[0]) => {
    const root = git(briefOf(inv)['workspaceDir'], 'rev-parse', '--path-format=absolute', '--git-common-dir').replace(/[\\/]\.git$/, '');
    writeIn(root, 'README.md', 'rewritten by the checker\n');
    return resultFor(inv, { contextId: 'chk-1', findings: [] });
  };
  const r = roles({ maker: makerWrites(GOOD_FILES), checker });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'blocked');
    assert.match(out.reasons.join(' '), /the checker changed the base repository/);
    assert.equal(out.checkerResult, null);
    assert.ok(p.types('run-1').includes('candidate.invalidated'));
  } finally { p.cleanup(); }
});
