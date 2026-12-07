import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import { makeHarness, mapObject, mapJson, recipeJson } from './helpers.ts';
import type { Harness } from './helpers.ts';

function project(h: Harness, map: Record<string, unknown> = mapObject()): void {
  h.write('.arcfactory/project.json', recipeJson());
  h.write('docs/arcfactory/map.json', `${JSON.stringify(map, null, 2)}\n`);
}
const mapOnDisk = (h: Harness) => JSON.parse(readFileSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json'), 'utf8')) as { revision: number; approval: null | { approver: string; planRevision: number; at: string }; outcome: string };

test('plan validate accepts a valid map and lists every problem of an invalid one', async () => {
  const h = makeHarness();
  try {
    project(h);
    const good = await h.run('plan', 'validate');
    assert.equal(good.code, 0);
    assert.match(good.out, /^map valid: docs\/arcfactory\/map\.json \(revision 1, 1 slice, size feature\)\n/);
    h.write('docs/arcfactory/map.json', mapJson({ slices: [{ ...(mapObject()['slices'] as object[])[0], dependsOn: ['S9'], allowedPaths: [] }] }));
    const bad = await h.run('plan', 'validate');
    assert.equal(bad.code, 1);
    assert.match(bad.err, /^error: map is not valid: .*slice S1 depends on unknown slice S9/);
    assert.match(bad.err, /slice S1 has empty allowedPaths/);
    assert.match(bad.err, /\nstage: plan\nwork changed: no\ncandidate: none\nnext: Fix the listed problems in docs\/arcfactory\/map\.json/);
  } finally { h.cleanup(); }
});

test('plan show renders the map as Markdown with its approval status', async () => {
  const h = makeHarness();
  try {
    project(h);
    const r = await h.run('plan', 'show');
    assert.equal(r.code, 0);
    assert.match(r.out, /^# Project map: proj-cli\n\n\*\*Status: PROPOSAL, not approved\*\* \(revision 1\)/);
    assert.match(r.out, /\| S1 \| Feature file \|/);
  } finally { h.cleanup(); }
});

test('plan approve needs --as, a human name, a named owner and a confirmation', async () => {
  const h = makeHarness();
  try {
    project(h);
    assert.equal((await h.run('plan', 'approve')).code, 3);
    const agent = await h.run('plan', 'approve', '--as', 'claude', '--yes');
    assert.equal(agent.code, 1);
    assert.match(agent.err, /^error: approver "claude" is not a named human/);
    const stranger = await h.run('plan', 'approve', '--as', 'mallory', '--yes');
    assert.equal(stranger.code, 1);
    assert.match(stranger.err, /approver "mallory" is not a named owner of this map \(owners: richard\)/);
    const noConfirm = await h.run('plan', 'approve', '--as', 'richard');
    assert.equal(noConfirm.code, 1);
    assert.match(noConfirm.err, /^error: approval of revision 1 was not confirmed/);
    assert.match(noConfirm.out, /Approve plan revision 1 of proj-cli as richard/);
    assert.equal(mapOnDisk(h).approval, null);
  } finally { h.cleanup(); }
});

test('plan approve --yes approves the exact revision, prints revision and owner, and logs it privately', async () => {
  const h = makeHarness();
  try {
    project(h);
    const r = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(r.code, 0);
    assert.match(r.out, /Approve plan revision 1 of proj-cli as richard/);
    assert.match(r.out, /Owners named on this map: richard/);
    assert.match(r.out, /approved: revision 1 by richard at 2026-12-06T10:00:00\.000Z/);
    assert.deepEqual({ ...mapOnDisk(h).approval, approvalId: undefined }, { approver: 'richard', planRevision: 1, at: '2026-12-06T10:00:00.000Z', approvalId: undefined });
    const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
    assert.ok(dir.ok);
    const store = openRunStore(dir.value);
    assert.ok(store.ok);
    const events = store.value.read();
    assert.ok(events.ok);
    assert.deepEqual(events.value.map((e) => [e.type, e.data['revision'], e.data['approver']]), [['plan.approved', 1, 'richard']]);
    const again = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(again.code, 1);
    assert.match(again.err, /revision 1 is already approved by richard/);
  } finally { h.cleanup(); }
});

test('on a terminal plan approve asks first: "yes" approves, anything else leaves the map alone', async () => {
  const h = makeHarness({ isTTY: true, answers: ['no', 'yes'] });
  try {
    project(h);
    const declined = await h.run('plan', 'approve', '--as', 'richard');
    assert.equal(declined.code, 1);
    assert.match(declined.err, /^error: approval of revision 1 was not confirmed/);
    assert.equal(mapOnDisk(h).approval, null);
    const accepted = await h.run('plan', 'approve', '--as', 'richard');
    assert.equal(accepted.code, 0);
    assert.equal(mapOnDisk(h).approval?.planRevision, 1);
  } finally { h.cleanup(); }
});

test('plan revise writes the next revision, shows the impact, and voids the approval', async () => {
  const h = makeHarness();
  try {
    project(h);
    await h.run('plan', 'approve', '--as', 'richard', '--yes');
    h.write('proposal.json', mapJson({ outcome: 'The marker says done, and a denial case is checked.', revision: 1 }));
    const r = await h.run('plan', 'revise', 'proposal.json');
    assert.equal(r.code, 0);
    assert.match(r.out, /revision 1 -> 2/);
    assert.match(r.out, /changed: outcome/);
    assert.match(r.out, /approval of revision 1 is void: revision 2 needs the owner's approval/);
    const disk = mapOnDisk(h);
    assert.equal(disk.revision, 2);
    assert.equal(disk.approval, null);
    assert.equal(disk.outcome, 'The marker says done, and a denial case is checked.');
    const same = await h.run('plan', 'revise', 'proposal.json');
    assert.equal(same.code, 0);
    assert.match(same.out, /no material change; revision stays 2/);
  } finally { h.cleanup(); }
});

test('plan commands make no model or network call', async () => {
  const h = makeHarness();
  try {
    project(h);
    await h.run('plan', 'validate'); await h.run('plan', 'show'); await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});

test('plan approve succeeds and warns when only map.md cannot be updated: the approval is in map.json', async () => {
  const h = makeHarness();
  try {
    project(h, mapObject({ size: 'product', trustBoundaries: ['not_applicable: synthetic'] }));
    h.write('docs/arcfactory/map.md/keep', 'x');
    const r = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\napproved: revision 1 by richard/);
    assert.match(r.err, /^warning: map\.md was not updated/m);
    assert.equal(mapOnDisk(h).approval?.approver, 'richard');
  } finally { h.cleanup(); }
});
