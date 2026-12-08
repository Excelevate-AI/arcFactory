import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import { exportProject, withRun } from './helpers.ts';
import type { Harness } from './helpers.ts';

function store(h: Harness) {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  const opened = openRunStore(dir.value, h.clock);
  assert.ok(opened.ok);
  return opened.value;
}

test('resume with no run says there is nothing to resume, for both inspect and resume', async () => {
  const h = withRun();
  try {
    exportProject(h);
    for (const args of [['resume', '--inspect'], ['resume']]) {
      const r = await h.run(...args);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /^RUN: none \(nothing_to_resume\)/);
      assert.match(r.out, /Next: No unfinished run exists\. Start a slice with "arcfactory run <slice-id>"\./);
    }
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});

test('resume --inspect reports an interrupted run read-only and makes no model call', async () => {
  const h = withRun();
  try {
    exportProject(h);
    const s = store(h);
    s.append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'guided' } });
    const before = s.read();
    assert.ok(before.ok);
    const r = await h.run('resume', '--inspect');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^RUN: run-x \(resumable\)/);
    assert.match(r.out, /Next: Run "arcfactory resume" to continue run-x\./);
    const after = s.read();
    assert.ok(after.ok);
    assert.equal(after.value.length, before.value.length);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});

test('resume continues the interrupted run to ready_for_owner_review, after the same confirmation as run', async () => {
  const h = withRun();
  try {
    exportProject(h);
    store(h).append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'autonomous' } });
    const refused = await h.run('resume');
    assert.equal(refused.code, 1);
    assert.match(refused.err, /^error: resume of run-x was not confirmed; nothing was resumed\nstage: resume\nwork changed: no\n/);
    const r = await h.run('resume', '--yes-risk');
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /RUN: run-x \(resumed\)/);
    assert.match(r.out, /slice S1: ready_for_owner_review/);
  } finally { h.cleanup(); }
});

test('resume blocks, with the NFR-08 shape and exit 2, on an effect whose outcome is unknown', async () => {
  const h = withRun();
  try {
    exportProject(h);
    const s = store(h);
    s.append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'guided' } });
    const target = join(h.repo.root, 'docs', 'arcfactory', 'packets', 'S1-abcdef1');
    const intended = s.intend({ runId: 'run-x', sliceId: 'S1', kind: 'packet.export', target, idempotencyKey: 'run-x:export:abcdef1' });
    assert.ok(intended.ok);
    const inspected = await h.run('resume', '--inspect');
    assert.equal(inspected.code, 2);
    assert.match(inspected.out, /^RUN: run-x \(blocked\)/);
    const r = await h.run('resume', '--yes-risk');
    assert.equal(r.code, 2, r.err + r.out);
    assert.match(r.err, /^error: packet export to .*S1-abcdef1 is incomplete \(manifest\.json is missing or unreadable/);
    assert.match(r.err, /\nstage: export\nwork changed: yes\ncandidate: none\nnext: Inspect .*S1-abcdef1, then export the packet again/);
    assert.equal(h.calls.runnerRun, 0);
  } finally { h.cleanup(); }
});
