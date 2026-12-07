import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliProject, customMaker, T0, writeIn } from '../adversarial/support.ts';

function gateProject() {
  const maker = customMaker((c) => { writeIn(c.dir, 'src/feature/done.txt', 'done\n'); writeIn(c.dir, 'src/auth/session.txt', 'x\n'); });
  return cliProject(maker, {
    export: false,
    map: {
      size: 'product', trustBoundaries: ['not_applicable: synthetic'], approval: { approvalId: 'p1', approver: 'richard', planRevision: 1, at: T0 },
      slices: [{ id: 'S1', title: 'Feature file', goal: 'Create the feature marker file', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/', 'src/auth/'], allowedData: [], checkIds: ['unit'], owner: 'richard' }],
    },
  });
}

test('`run` on a slice whose run is stopped at an open gate says resume is the next action and starts nothing; the run output says so too', async () => {
  const h = gateProject();
  try {
    const first = await h.run('run', 'S1', '--yes-risk');
    assert.match(first.out, /arcfactory resume/);
    const again = await h.run('run', 'S1', '--yes-risk');
    assert.equal(again.code, 1);
    assert.match(again.err, /arcfactory resume/);
    assert.match(again.err, /arcfactory approve/);
  } finally { h.cleanup(); }
});

test('`resume` before the approval keeps the one waiting item and does not run the maker again; after `approve` it reaches ready', async () => {
  const h = gateProject();
  try {
    const first = await h.run('run', 'S1', '--yes-risk');
    const id = /waiting (\S+): Approve gate:security_review/.exec(first.out)?.[1];
    assert.ok(id);
    const early = await h.run('resume', '--yes-risk');
    assert.equal(early.code, 2);
    assert.match(early.out, new RegExp(`waiting ${id}:`));
    const status = JSON.parse((await h.run('status', '--json')).out) as { waiting: unknown[] };
    assert.equal(status.waiting.length, 1);
    assert.equal((await h.run('approve', id!, '--as', 'richard', '--yes')).code, 0);
    const done = await h.run('resume', '--yes-risk');
    assert.equal(done.code, 0, done.out + done.err);
    assert.match(done.out, /ready_for_owner_review/);
  } finally { h.cleanup(); }
});
