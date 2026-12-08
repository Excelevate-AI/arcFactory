import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { workspaceDirFor } from '../../src/controller/maker.ts';
import { repoFingerprint } from '../../src/workspace/index.ts';
import { basePolicy, existsSync, git, GOOD_FILES, makeProject, makerWrites, nodeCheck, roles, resultFor } from './harness.ts';

test('the maker works in an isolated worktree on the frozen base and yields one exact candidate', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES) });
  const p = makeProject({ runner: r.runner });
  try {
    const before = await repoFingerprint(p.repo.root);
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const wsDir = workspaceDirFor(p.stateDir, 'run-1', 1);

    assert.equal(r.calls.maker.length, 1);
    const inv = r.calls.maker[0]!;
    assert.equal(inv.role, 'maker');
    assert.equal(inv.stage, 'build');
    assert.equal(inv.inputRevision, p.repo.base);
    assert.deepEqual(inv.allowedPaths, ['src/feature/', 'test/feature/']);
    assert.deepEqual(inv.policy, { allowRepoLog: false, allowPush: false, allowPr: false });
    assert.ok(inv.allowedTools.includes('Edit'));
    assert.equal(inv.pinnedArcstackVersion, 'arcstack-1.4.0');

    assert.ok(existsSync(wsDir));
    assert.equal(out.candidate?.base, p.repo.base);
    assert.equal(out.candidate?.head, git(wsDir, 'rev-parse', 'HEAD'));
    assert.deepEqual(out.candidate?.changedPaths, ['src/feature/done.txt']);
    assert.equal(out.candidate?.attempt, 1);
    assert.equal(out.attempts, 1);

    const types = p.types('run-1').filter((t) => !t.startsWith('lock.') && t !== 'assumption.recorded');
    assert.deepEqual(types.slice(3, 9), ['effect.intended', 'effect.confirmed', 'pack.built', 'role.invoked', 'role.result', 'candidate.captured']);
    const effects = p.store.pendingEffects();
    assert.ok(effects.ok);
    assert.deepEqual(effects.value, []);
    assert.equal(await repoFingerprint(p.repo.root), before);
  } finally { p.cleanup(); }
});

test('a maker that reports blocked or fail, or returns nonsense, is a blocked outcome and never green', async () => {
  const cases: Array<[string, (inv: any) => unknown, RegExp]> = [
    ['blocked', (inv) => resultFor(inv, { status: 'blocked', blockedReason: 'needs the owner', candidateHead: undefined }), /maker reported blocked: needs the owner/],
    ['fail', (inv) => resultFor(inv, { status: 'fail', candidateHead: 'a'.repeat(40) }), /maker reported fail/],
    ['prose', () => 'All done, trust me', /maker blocked \(malformed\)/],
    ['crash', () => { throw new Error('runner died'); }, /maker blocked \(runner_error\): runner died/],
  ];
  for (const [name, step, reason] of cases) {
    const r = roles({ maker: step });
    const p = makeProject({ runner: r.runner });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: `run-${name}` });
      assert.equal(out.stopReason, 'blocked', name);
      assert.equal(out.label, 'blocked', name);
      assert.equal(out.candidate, null, name);
      assert.notEqual(out.readiness.state, 'ready_for_owner_review', name);
      assert.match(out.reasons.join('\n'), reason, name);
    } finally { p.cleanup(); }
  }
});

test('a maker that writes a run log in its worktree is blocked with the violation recorded (AF-014)', async () => {
  const r = roles({ maker: makerWrites({ ...GOOD_FILES, '.arcstack/run-log.jsonl': '{"step":1}\n' }, { after: () => {} }) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'blocked');
    assert.match(out.reasons.join('\n'), /maker caused unapproved effects: repo_log \(\.arcstack\/ appeared\)/);
    const events = p.store.readRun('run-1');
    assert.ok(events.ok);
    const result = events.value.find((e) => e.type === 'role.result');
    assert.deepEqual(result?.data['violations'], [{ kind: 'repo_log', detail: '.arcstack/ appeared' }]);
  } finally { p.cleanup(); }
});

test('a reported head that differs from the captured head blocks the candidate', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES, { head: 'f'.repeat(40) }) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'blocked');
    assert.match(out.reasons.join('\n'), /the maker reported head f{40} but the worktree is at [0-9a-f]{40}/);
    assert.ok(p.types('run-1').includes('candidate.invalidated'));
    assert.equal(out.label, 'blocked');
  } finally { p.cleanup(); }
});

test('changes outside the allowed paths block the candidate and no check is run', async () => {
  const marker = join(tmpdir(), `arcf-marker-${process.pid}-${Date.now()}`);
  const policy = basePolicy({ checks: [nodeCheck('unit', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)] });
  const r = roles({ maker: makerWrites({ ...GOOD_FILES, 'src/other/leak.ts': 'export {};\n' }) });
  const p = makeProject({ runner: r.runner, policy });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'blocked');
    assert.match(out.reasons.join('\n'), /outside the slice scope: src\/other\/leak\.ts/);
    assert.deepEqual(out.receipts, []);
    assert.equal(existsSync(marker), false);
    assert.equal(r.calls.checker.length, 0);
    assert.notEqual(out.candidate, null);
  } finally { p.cleanup(); }
});
