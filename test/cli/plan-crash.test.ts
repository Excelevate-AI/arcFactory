import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readApprovalLedger } from '../../src/policy/index.ts';
import { openApprovalVerifier, openRunStore, projectStateDir } from '../../src/store/index.ts';
import { makeHarness, mapJson, recipeJson } from './helpers.ts';
import type { Harness } from './helpers.ts';

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'plan-approve-child.ts');
const MAP_DIR = ['docs', 'arcfactory'];

function project(h: Harness): void {
  h.write('.arcfactory/project.json', recipeJson());
  // A Product plan, so that approval is what gates a maker (N12).
  h.write('docs/arcfactory/map.json', mapJson({ size: 'product', trustBoundaries: ['not_applicable: synthetic'] }));
}

function killAt(h: Harness, crashAt: string): void {
  const res = spawnSync(process.execPath, [CHILD], {
    env: { ...process.env, ARCF_CHILD: JSON.stringify({ repoRoot: h.repo.root, stateRoot: h.stateRoot, crashAt }) }, encoding: 'utf8',
  });
  assert.equal(res.status, 137, `child did not die at ${crashAt}: status ${String(res.status)}\n${res.stdout}\n${res.stderr}`);
}

const mapOnDisk = (h: Harness) => JSON.parse(readFileSync(join(h.repo.root, ...MAP_DIR, 'map.json'), 'utf8')) as { revision: number; approval: null | { approver: string; planRevision: number; approvalId: string } };
const leftovers = (h: Harness) => readdirSync(join(h.repo.root, ...MAP_DIR)).filter((n) => n.endsWith('.tmp'));

function planApprovals(h: Harness) {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  const s = openRunStore(dir.value, h.clock);
  assert.ok(s.ok);
  const events = s.value.read();
  assert.ok(events.ok);
  const verifier = openApprovalVerifier({ stateDir: dir.value });
  const records = events.value.filter((e) => e.type === 'plan.approved');
  return { records, verifier, events: events.value };
}

const POINTS: Array<{ at: string; name: string; approvedAfterKill: boolean }> = [
  { at: 'map.json:temp-written', name: 'after the temp file is written, before the rename', approvedAfterKill: false },
  { at: 'map.json:renamed', name: 'after the rename, before map.md', approvedAfterKill: true },
  { at: 'plan.approved:before-record', name: 'after both map files, before the signed record', approvedAfterKill: true },
];

for (const point of POINTS) {
  test(`AF-024/NFR-04: a hard kill during plan approve ${point.name} never tears map.json, and a re-run completes it once`, async () => {
    const h = makeHarness();
    try {
      project(h);
      killAt(h, point.at);
      // map.json is whole: the old unapproved map or the fully approved one, never half of either.
      const after = mapOnDisk(h);
      assert.equal(after.revision, 1);
      if (point.approvedAfterKill) assert.deepEqual([after.approval?.approver, after.approval?.planRevision], ['richard', 1]);
      else assert.equal(after.approval, null);
      assert.equal(planApprovals(h).records.length, 0, 'no signed record yet');
      // N12: whatever map.json says, a kill before the signed record leaves the plan NOT approved, and no maker can launch on it.
      const status = JSON.parse((await h.run('status', '--json')).out) as { outcome: { approval: { state: string } } };
      assert.equal(status.outcome.approval.state, 'proposal', 'map.json may name an approver; without the signed record the plan is not approved');
      const early = await h.run('run', 'S1', '--yes-risk');
      assert.notEqual(early.code, 0);
      assert.equal(h.calls.runnerRun, 0, 'no maker ran on a half-approved plan');
      if (point.approvedAfterKill) assert.match(early.err, /^error: plan revision 1 is not approved: /);

      const again = await h.run('plan', 'approve', '--as', 'richard', '--yes');
      assert.equal(again.code, 0, again.err + again.out);
      assert.equal(mapOnDisk(h).approval?.approver, 'richard');
      assert.equal(mapOnDisk(h).approval?.planRevision, 1);
      const md = readFileSync(join(h.repo.root, ...MAP_DIR, 'map.md'), 'utf8');
      assert.match(md, /\*\*Status: approved revision 1\*\* by richard/);
      assert.deepEqual(leftovers(h), [], 'no stale temp file survives the re-run');

      const { records, verifier, events } = planApprovals(h);
      assert.equal(records.length, 1, 'exactly one signed plan.approved record');
      assert.equal(records[0]!.data['approvalId'], mapOnDisk(h).approval?.approvalId, 'the record names the approval in force');
      assert.ok(verifier.ok);
      assert.ok(typeof records[0]!.data['approvalMac'] === 'string' && (records[0]!.data['approvalMac'] as string).length > 0);
      assert.equal(readApprovalLedger(events).forged.length, 0);
      const approvedStatus = JSON.parse((await h.run('status', '--json')).out) as { outcome: { approval: { state: string; approver: string } } };
      assert.deepEqual([approvedStatus.outcome.approval.state, approvedStatus.outcome.approval.approver], ['approved', 'richard']);

      // A third run is refused as already approved, and records nothing more.
      const third = await h.run('plan', 'approve', '--as', 'richard', '--yes');
      assert.equal(third.code, 1);
      assert.match(third.err, /revision 1 is already approved by richard/);
      assert.equal(planApprovals(h).records.length, 1);
      assert.equal(existsSync(join(h.repo.root, ...MAP_DIR, 'map.md')), true);
    } finally { h.cleanup(); }
  });
}

test('AF-024: a half-finished approval by one person is not completed by another name', async () => {
  const h = makeHarness();
  try {
    project(h);
    killAt(h, 'map.json:renamed');
    const other = await h.run('plan', 'approve', '--as', 'richard-two', '--yes');
    assert.equal(other.code, 1);
    assert.equal(mapOnDisk(h).approval?.approver, 'richard');
    assert.equal(planApprovals(h).records.length, 0);
  } finally { h.cleanup(); }
});
