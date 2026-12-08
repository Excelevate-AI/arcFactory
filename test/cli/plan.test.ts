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
    assert.deepEqual(events.value.map((e) => [e.type, e.data['revision'], e.data['approver']]), [['key.created', undefined, undefined], ['plan.approved', 1, 'richard']], 'the key record init wrote, then the approval');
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

// ---- AF-010: promote-spike
const SPIKE_EVIDENCE = 'spikes/ocr-trial/notes.md';

/** A project whose map is an approved spike (revision 1) with disposable evidence committed in the repo. */
function spikeProject(h: Harness): void {
  h.write('.arcfactory/project.json', recipeJson());
  h.write(SPIKE_EVIDENCE, 'disposable proof: OCR works on one page\n');
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({
    size: 'spike', approval: { approvalId: 'ap-1', approver: 'richard', planRevision: 1, at: '2026-12-01T00:00:00.000Z' },
    slices: [{ ...(mapObject()['slices'] as object[])[0], allowedPaths: ['spikes/ocr-trial/'] }],
  }), null, 2)}\n`);
}
function promoted(over: Record<string, unknown> = {}): string {
  return JSON.stringify(mapObject({
    revision: 2, size: 'feature', constraints: [`base: ${'4b825dc6'}`, 'Synthetic documents only'],
    slices: [{ ...(mapObject()['slices'] as object[])[0], allowedPaths: ['src/ocr/', 'test/ocr/'] }],
    ...over,
  }), null, 2);
}

test('AF-010: plan promote-spike writes the new map UNAPPROVED, keeps the spike evidence, and says a new approval is required', async () => {
  const h = makeHarness();
  try {
    spikeProject(h);
    h.write('proposals/ocr-feature.json', promoted());
    const before = readFileSync(join(h.repo.root, SPIKE_EVIDENCE), 'utf8');
    const r = await h.run('plan', 'promote-spike', 'spike-ocr-1', '--evidence', SPIKE_EVIDENCE, '--map', 'proposals/ocr-feature.json');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /promoted spike spike-ocr-1 to a feature map: revision 2, NOT approved/);
    assert.match(r.out, /a new approval is required: arcfactory plan approve --as "<Name>"/);
    assert.match(r.out, /spike evidence kept, never accepted as code: spikes\/ocr-trial\/notes\.md/);
    const map = mapOnDisk(h);
    assert.equal(map.revision, 2);
    assert.equal(map.approval, null);
    assert.ok((map as unknown as { constraints: string[] }).constraints.includes('promoted-from: spike-ocr-1'));
    assert.equal(readFileSync(join(h.repo.root, SPIKE_EVIDENCE), 'utf8'), before);
    const show = await h.run('status', '--json');
    assert.equal((JSON.parse(show.out) as { outcome: { approval: { state: string } } }).outcome.approval.state, 'proposal');
  } finally { h.cleanup(); }
});

test('AF-010: promote-spike refuses a proposal that is still a spike, has no base, no acceptance checks or reuses the spike path, and changes nothing', async () => {
  const h = makeHarness();
  try {
    spikeProject(h);
    const original = readFileSync(join(h.repo.root, 'docs/arcfactory/map.json'), 'utf8');
    const cases: Array<[string, string, RegExp]> = [
      ['still a spike', promoted({ size: 'spike' }), /promotion needs a feature or product brief, not size "spike"/],
      ['no base', promoted({ constraints: ['Synthetic documents only'] }), /promotion needs a base revision/],
      ['reuses evidence', promoted({ slices: [{ ...(mapObject()['slices'] as object[])[0], allowedPaths: ['spikes/ocr-trial/'] }] }), /reuses spike evidence "spikes\/ocr-trial\/notes\.md"/],
      ['no acceptance', promoted({ acceptance: [], slices: [{ ...(mapObject()['slices'] as object[])[0], acceptanceIds: [], allowedPaths: ['src/ocr/'] }] }), /promotion needs acceptance items/],
    ];
    for (const [name, doc, pattern] of cases) {
      h.write('proposals/p.json', doc);
      const r = await h.run('plan', 'promote-spike', 'spike-ocr-1', '--evidence', SPIKE_EVIDENCE, '--map', 'proposals/p.json');
      assert.equal(r.code, 1, `${name}: ${r.out}`);
      assert.match(r.err, pattern, name);
      assert.match(r.err, /\nstage: plan\nwork changed: no\n/, name);
      assert.equal(readFileSync(join(h.repo.root, 'docs/arcfactory/map.json'), 'utf8'), original, `${name}: map.json untouched`);
    }
  } finally { h.cleanup(); }
});

test('AF-010: promote-spike refuses evidence that is not in the repository, a revision that does not move forward, and unreadable input', async () => {
  const h = makeHarness();
  try {
    spikeProject(h);
    h.write('proposals/p.json', promoted());
    const missing = await h.run('plan', 'promote-spike', 'spike-ocr-1', '--evidence', 'spikes/ghost/', '--map', 'proposals/p.json');
    assert.equal(missing.code, 1);
    assert.match(missing.err, /spike evidence "spikes\/ghost\/" does not exist in the repository/);
    for (const bad of ['../outside.md', '/etc/passwd']) {
      const esc = await h.run('plan', 'promote-spike', 'spike-ocr-1', '--evidence', bad, '--map', 'proposals/p.json');
      assert.equal(esc.code, 1, bad);
      assert.match(esc.err, /must be a path inside the repository/);
    }
    h.write('proposals/same-revision.json', promoted({ revision: 1 }));
    const stale = await h.run('plan', 'promote-spike', 'spike-ocr-1', '--evidence', SPIKE_EVIDENCE, '--map', 'proposals/same-revision.json');
    assert.equal(stale.code, 1);
    assert.match(stale.err, /revision 1 must be higher than the current revision 1/);
    const nofile = await h.run('plan', 'promote-spike', 'spike-ocr-1', '--evidence', SPIKE_EVIDENCE, '--map', 'proposals/nope.json');
    assert.equal(nofile.code, 1);
    assert.match(nofile.err, /proposals\/nope\.json cannot be read as JSON/);
  } finally { h.cleanup(); }
});

test('AF-010: promote-spike needs a spike id, at least one --evidence and a --map (usage error, exit 3)', async () => {
  const h = makeHarness();
  try {
    spikeProject(h);
    assert.equal((await h.run('plan', 'promote-spike')).code, 3);
    assert.equal((await h.run('plan', 'promote-spike', 'spike-1', '--map', 'x.json')).code, 3);
    assert.equal((await h.run('plan', 'promote-spike', 'spike-1', '--evidence', SPIKE_EVIDENCE)).code, 3);
    assert.match((await h.run('plan', 'promote-spike')).err, /promote-spike needs a spike id/);
  } finally { h.cleanup(); }
});
