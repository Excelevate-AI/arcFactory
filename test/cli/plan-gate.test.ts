// N12: a maker may be launched only on a plan whose SIGNED approval record matches the exact map revision and content.
// The `approval` block inside map.json is display only. These tests drive the real CLI against a real temp repo and state root;
// the only fake is the scripted role runner, whose call count is the observable "a maker was launched".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planApprovalPayload } from '../../src/policy/index.ts';
import { approvalRecordFor } from '../../src/plan/index.ts';
import { createApprovalKey, openApprovalSigner, openRunStore, projectStateDir } from '../../src/store/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import type { ProjectMap } from '../../src/domain/types.ts';
import { makeHarness, mapObject, recipeJson } from './helpers.ts';
import type { Harness } from './helpers.ts';

const MAP_PATH = ['docs', 'arcfactory', 'map.json'];
const HAND_WRITTEN = { approvalId: 'typed-by-hand', approver: 'richard', planRevision: 1, at: '2026-12-06T10:00:00.000Z' };
const product = (over: Record<string, unknown> = {}) => mapObject({ size: 'product', trustBoundaries: ['not_applicable: synthetic'], ...over });

function setup(map: Record<string, unknown>, files: Record<string, string> = GOOD_FILES) {
  const r = roles({ maker: makerWrites(files), checker: checkerPasses() });
  const h = makeHarness({ runner: r.runner });
  h.write('.arcfactory/project.json', recipeJson({
    checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }],
  }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(map, null, 2)}\n`);
  return { r, h };
}

const readMapFile = (h: Harness) => JSON.parse(readFileSync(join(h.repo.root, ...MAP_PATH), 'utf8')) as Record<string, unknown>;
const writeMapFile = (h: Harness, m: Record<string, unknown>) => writeFileSync(join(h.repo.root, ...MAP_PATH), `${JSON.stringify(m, null, 2)}\n`);

function stateDirOf(h: Harness): string {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  return dir.value;
}
function appendToLog(h: Harness, type: 'plan.approved', data: Record<string, unknown>): void {
  const store = openRunStore(stateDirOf(h), h.clock);
  assert.ok(store.ok);
  store.value.append({ type, runId: 'plan-r1', data });
}

/** The exact refusal a human sees when the plan is not approved: NFR-08 shape, the reason, and the repair. */
function assertRefusedAsUnapproved(out: { code: number; out: string; err: string }, reason: RegExp): void {
  assert.equal(out.code, 1, out.out + out.err);
  const lines = out.err.split('\n');
  assert.match(lines[0]!, /^error: plan revision 1 is not approved: /);
  assert.match(lines[0]!, reason);
  assert.equal(lines[2], 'work changed: no');
  assert.match(lines[4]!, /^next: .*arcfactory plan approve --as "richard"/);
  assert.equal(lines.length, 6, 'five NFR-08 lines and a trailing newline');
}

test('N12: a hand-written approval block never launches a maker; the refusal is NFR-08 shaped and names `arcfactory plan approve`', async () => {
  const { r, h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const out = await h.run('run', 'S1', '--yes-risk');
    assertRefusedAsUnapproved(out, /approval block .* display only/);
    assert.equal(r.calls.maker.length, 0);
    assert.equal(h.calls.runnerRun, 0);
  } finally { h.cleanup(); }
});

test('N12: resume of a run stopped at an open gate is refused when the map no longer matches its signed approval', async () => {
  const GATED = { ...GOOD_FILES, 'src/auth/session.txt': 'x\n' };
  const { r, h } = setup(product({
    slices: [{ id: 'S1', title: 'Feature file', goal: 'Create the feature marker file', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/', 'src/auth/'], allowedData: [], checkIds: ['unit'], owner: 'richard' }],
  }), GATED);
  try {
    assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0);
    const first = await h.run('run', 'S1', '--yes-risk');
    const id = /waiting (\S+): Approve gate:security_review/.exec(first.out)?.[1];
    assert.ok(id, first.out + first.err);
    assert.equal((await h.run('approve', id, '--as', 'richard', '--yes')).code, 0);
    const makerCalls = r.calls.maker.length;
    // The map is hand-edited under the run (same revision), then the run is resumed.
    const m = readMapFile(h);
    m['outcome'] = 'Edited while the run was stopped.';
    writeMapFile(h, m);
    const resumed = await h.run('resume', '--yes-risk');
    assert.equal(resumed.code, 1, resumed.out + resumed.err);
    assert.match(resumed.err, /^error: plan revision 1 is not approved: map\.json changed after revision 1 was approved/);
    assert.match(resumed.err, /\nnext: .*arcfactory plan approve --as "richard"/);
    assert.equal(r.calls.maker.length, makerCalls, 'resume launched no maker');
  } finally { h.cleanup(); }
});

test('N12: after `plan approve` (the signed record) the same map launches the maker', async () => {
  const { r, h } = setup(product());
  try {
    const approved = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(approved.code, 0, approved.err);
    const out = await h.run('run', 'S1', '--yes-risk');
    assert.equal(out.code, 0, out.err + out.out);
    assert.equal(r.calls.maker.length, 1);
  } finally { h.cleanup(); }
});

test('N12: map.json edited after approval (same revision, different content) no longer launches a maker', async () => {
  const { r, h } = setup(product());
  try {
    assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0);
    const m = readMapFile(h);
    m['outcome'] = 'Something the approver never saw.';
    writeMapFile(h, m);
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /changed after revision 1 was approved/);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
});

test('N12: a revision bumped by hand, keeping the old approval block, is not approved', async () => {
  const { r, h } = setup(product());
  try {
    assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0);
    const m = readMapFile(h);
    m['revision'] = 2;
    m['approval'] = { ...(m['approval'] as object), planRevision: 2 };
    writeMapFile(h, m);
    const out = await h.run('run', 'S1', '--yes-risk');
    assert.equal(out.code, 1);
    assert.match(out.err, /^error: plan revision 2 is not approved: /);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
});

test('N12: an unsigned plan.approved record, even a perfect copy of the real fields, approves nothing', async () => {
  const { r, h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const map = readMapFile(h) as unknown as ProjectMap;
    appendToLog(h, 'plan.approved', { ...approvalRecordFor(map, HAND_WRITTEN) });
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /approval block/);
    // And a record with a made-up MAC of the right shape.
    appendToLog(h, 'plan.approved', { ...approvalRecordFor(map, HAND_WRITTEN), approvalMac: `v2:${'0'.repeat(64)}` });
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /approval block/);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
});

test('N12: a tampered record (a real signature moved onto different content) approves nothing', async () => {
  const { r, h } = setup(product());
  try {
    assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0);
    // The maker edits the plan and re-uses the genuine signature: copy the real record's MAC onto a record for the edited content.
    const store = openRunStore(stateDirOf(h), h.clock);
    assert.ok(store.ok);
    const log = store.value.read();
    assert.ok(log.ok);
    const real = log.value.find((e) => e.type === 'plan.approved')!;
    const m = readMapFile(h);
    m['outcome'] = 'Edited after approval.';
    writeMapFile(h, m);
    const edited = approvalRecordFor(m as unknown as ProjectMap, { approver: 'richard', approvalId: String(real.data['approvalId']), at: String(real.data['at']) });
    appendToLog(h, 'plan.approved', { ...edited, approvalMac: real.data['approvalMac'] });
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /changed after revision 1 was approved/);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
});

test('N12: a record signed with another project\'s key approves nothing, however well formed', async () => {
  const { r, h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const otherState = join(h.stateRoot, 'projects', 'some-other-project');
    assert.ok(createApprovalKey({ stateDir: otherState }).ok);
    const other = openApprovalSigner({ stateDir: otherState });
    assert.ok(other.ok);
    const map = readMapFile(h) as unknown as ProjectMap;
    const record = approvalRecordFor(map, HAND_WRITTEN);
    appendToLog(h, 'plan.approved', { ...record, approvalMac: other.value.sign(planApprovalPayload(record)) });
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /approval block/);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
});

test('N12: a record for another project (same key) approves nothing', async () => {
  const { r, h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const signer = openApprovalSigner({ stateDir: stateDirOf(h) });
    assert.ok(signer.ok);
    const map = readMapFile(h) as unknown as ProjectMap;
    const record = { ...approvalRecordFor(map, HAND_WRITTEN), projectId: 'some-other-project' };
    appendToLog(h, 'plan.approved', { ...record, approvalMac: signer.value.sign(planApprovalPayload(record)) });
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /approval block/);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
});

test('N12: a migrated map (an old-format record with no content digest) is refused, and re-running `plan approve` repairs it exactly once', async () => {
  const { r, h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const signer = openApprovalSigner({ stateDir: stateDirOf(h) });
    assert.ok(signer.ok);
    // What an older arcFactory wrote: a signed record without mapDigest.
    const old = { kind: 'plan.approval', projectId: 'proj-cli', revision: 1, approver: 'richard', approvalId: HAND_WRITTEN.approvalId, at: HAND_WRITTEN.at };
    appendToLog(h, 'plan.approved', { revision: 1, approver: 'richard', approvalId: HAND_WRITTEN.approvalId, at: HAND_WRITTEN.at, approvalMac: signer.value.sign(old) });
    assertRefusedAsUnapproved(await h.run('run', 'S1', '--yes-risk'), /approval block/);
    const repaired = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(repaired.code, 0, repaired.err);
    assert.equal((await h.run('run', 'S1', '--yes-risk')).code, 0);
    assert.equal(r.calls.maker.length, 1);
    const again = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(again.code, 1);
    assert.match(again.err, /already approved by richard/);
  } finally { h.cleanup(); }
});

test('N12: status shows a hand-written block as a proposal and says why; after `plan approve` it is APPROVED', async () => {
  const { h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const before = await h.run('status');
    assert.match(before.out, /Plan revision 1: PROPOSAL, not approved/);
    assert.match(before.out, /cannot start: plan not approved/);
    assert.match(before.out, /approval block/);
    assert.match(before.out, /arcfactory plan approve/);
    const json = JSON.parse((await h.run('status', '--json')).out) as { outcome: { approval: { state: string; approver: string | null } } };
    assert.deepEqual([json.outcome.approval.state, json.outcome.approval.approver], ['proposal', null]);

    assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0);
    const after = await h.run('status');
    assert.match(after.out, /Plan revision 1: APPROVED by richard/);
    assert.doesNotMatch(after.out, /cannot start: plan not approved/);
  } finally { h.cleanup(); }
});

test('N12: plan show says when the approval block in the file is not backed by a signed record', async () => {
  const { h } = setup(product({ approval: HAND_WRITTEN }));
  try {
    const shown = await h.run('plan', 'show');
    assert.equal(shown.code, 0);
    assert.match(shown.out, /NOT APPROVED:/);
    assert.match(shown.out, /arcfactory plan approve/);
    assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0);
    assert.doesNotMatch((await h.run('plan', 'show')).out, /NOT APPROVED:/);
  } finally { h.cleanup(); }
});

test('a Feature map needs no approval to launch, with or without a block (AF-009 gates Product size only)', async () => {
  const { r, h } = setup(mapObject({ approval: HAND_WRITTEN }));
  try {
    assert.equal((await h.run('run', 'S1', '--yes-risk')).code, 0);
    assert.equal(r.calls.maker.length, 1);
  } finally { h.cleanup(); }
});
