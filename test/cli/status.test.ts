import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import { makeHarness, mapJson, recipeJson, sentinelRunner } from './helpers.ts';
import type { Harness } from './helpers.ts';

function project(h: Harness, map = true): void {
  h.write('.arcfactory/project.json', recipeJson());
  if (map) h.write('docs/arcfactory/map.json', mapJson());
}

test('status without a recipe fails in the NFR-08 shape and tells the owner to init', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('status');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: \.arcfactory\/project\.json not found/);
    assert.match(r.err, /\nstage: status\nwork changed: no\ncandidate: none\nnext: Run "arcfactory init --project <id> --arcstack <version>"/);
  } finally { h.cleanup(); }
});

test('status with a map but no run state says so and still shows the outcome and the next action', async () => {
  const h = makeHarness();
  try {
    project(h);
    const r = await h.run('status');
    assert.equal(r.code, 0);
    assert.match(r.out, /^ARCFACTORY STATUS: proj-cli/);
    assert.match(r.out, /No run state yet for this project: no run has started\./);
    assert.match(r.out, /Outcome: The feature marker file exists and says done\./);
    assert.match(r.out, /Plan revision 1: PROPOSAL, not approved/);
    assert.match(r.out, /Action: Start slice S1 with "arcfactory run S1"\./);
    assert.equal(/\u001b/.test(r.out), false);
  } finally { h.cleanup(); }
});

test('status --json is the status model and reads the private run log', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
    assert.ok(dir.ok);
    const opened = openRunStore(dir.value, h.clock);
    assert.ok(opened.ok);
    const store = opened.value;
    store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: { mode: 'guided' } });
    store.append({ type: 'slice.admitted', runId: 'run-1', sliceId: 'S1', data: { owner: 'richard' } });
    store.append({ type: 'candidate.captured', runId: 'run-1', sliceId: 'S1', attempt: 1, data: { base: 'a'.repeat(40), head: 'b'.repeat(40) } });
    const r = await h.run('status', '--json');
    assert.equal(r.code, 0);
    const model = JSON.parse(r.out) as { schema: string; candidate: { head: string; state: string }; sourceTime: { latestEventSeq: number } };
    assert.equal(model.schema, 'arcfactory.status/1');
    assert.equal(model.candidate.head, 'b'.repeat(40));
    assert.equal(model.sourceTime.latestEventSeq, 3);
    const text = await h.run('status', '--source');
    assert.match(text.out, /Candidate: base aaaaaaa head bbbbbbb \(attempt 1\)/);
    assert.match(text.out, /Run log: .*events\.jsonl/);
  } finally { h.cleanup(); }
});

test('status makes no model call and no network call (NFR-02)', async () => {
  const h = makeHarness({ runner: sentinelRunner() });
  try {
    project(h);
    const r = await h.run('status');
    assert.equal(r.code, 0);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});
