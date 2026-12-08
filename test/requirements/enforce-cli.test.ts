import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createApprovalKey, openApprovalSigner, openRunStore } from '../../src/store/index.ts';
import { requirementsApprovalPayload } from '../../src/policy/index.ts';
import { stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { requirementsDigest } from '../../src/requirements/schema.ts';
import { countOf, editFile, events, readText, REQ_FILE, reqFile, reqProject } from './helpers.ts';

let h: Harness;
afterEach(() => h?.cleanup());

const workspaces = (): string[] => { const d = `${stateDirFor(h)}-workspaces`; return existsSync(d) ? readdirSync(d) : []; };
const lines = (e: string): string[] => e.split('\n');
const approve = async (who = 'richard') => { const r = await h.run('requirements', 'approve', '--as', who, '--yes-risk'); assert.equal(r.code, 0, r.err); };

/** One refused launch: the five-line failure, exit 1, before any prompt, with no maker, workspace or event. */
async function refused(argv: string[], state: string, stage = 'run') {
  const before = events(h).length;
  const r = await h.run(...argv);
  const l = lines(r.err);
  assert.equal(r.code, 1, `${state}: ${r.err}${r.out}`);
  assert.match(l[0]!, new RegExp(`^error: requirements not approved, so no maker was started \\(${state}\\): `), l[0]);
  assert.equal(l[1], `stage: ${stage}`);
  assert.equal(l[2], 'work changed: no');
  assert.equal(l[3], 'candidate: none');
  assert.match(l[4]!, /^next: /);
  assert.equal(h.calls.runnerRun, 0, 'no maker or checker was invoked');
  assert.deepEqual(workspaces(), [], 'no workspace was created');
  assert.equal(r.out, '', 'refused before the confirmation text');
  assert.equal(events(h).length, before, 'no event was appended');
  return l;
}

test('run on an opted-in map with no approval is refused with the exact reason and repair', async () => {
  h = reqProject();
  const l = await refused(['run', 'S1', '--yes-risk'], 'not_approved');
  assert.match(l[0]!, /docs\/arcfactory\/requirements\.json \(digest [0-9a-f]{12}\) has no signed approval\.$/);
  assert.match(l[4]!, /^next: Review docs\/arcfactory\/requirements\.json, then run "arcfactory requirements approve --as "<Name>"" as the owner; nothing is approved until that signed record exists\.$/);
});

test('run is allowed once the requirements are approved, and the maker runs', async () => {
  h = reqProject();
  await approve();
  const r = await h.run('run', 'S1', '--yes-risk');
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(h.calls.runnerRun > 0, true);
});

test('an edit to a requirement after approval stales it: run is refused naming the earlier approval; a whitespace edit is not', async () => {
  h = reqProject();
  await approve();
  h.write(REQ_FILE, JSON.stringify(JSON.parse(readText(h, REQ_FILE)), null, 8).replace(/\n/g, '\r\n'));
  // whitespace and line endings alone: still approved (checked through show, so no maker is run here)
  assert.match((await h.run('requirements', 'show')).out, /APPROVED by richard/);
  editFile(h, REQ_FILE, (s) => s.replace('says done.', 'says done today.'));
  const l = await refused(['run', 'S1', '--yes-risk'], 'stale');
  assert.match(l[0]!, /changed since it was approved \(its digest [0-9a-f]{12} no longer matches the signed approval \S*requirements-approval-\S+ of [0-9a-f]{12}\)/);
  assert.match(l[4]!, /run "arcfactory requirements approve --as "<Name>"" again; the earlier approval no longer applies\./);
});

test('a forged, unsigned or wrong-signature requirements.approved record is not an approval: run is refused as forged', async () => {
  h = reqProject();
  const digest = '1'.repeat(64);
  const s = openRunStore(stateDirFor(h), h.clock); assert.ok(s.ok);
  s.value.append({ type: 'requirements.approved', runId: 'requirements', data: { projectId: 'proj-cli', approver: 'richard', approvalId: 'rq-fake', at: 't', requirementsDigest: digest } });
  s.value.append({ type: 'requirements.approved', runId: 'requirements', data: { projectId: 'proj-cli', approver: 'richard', approvalId: 'rq-fake2', at: 't', requirementsDigest: digest, approvalMac: `v2:${'0'.repeat(64)}` } });
  const l = await refused(['run', 'S1', '--yes-risk'], 'forged');
  assert.match(l[0]!, /event \d+ requirements\.approved \(bad_signature\), event \d+ requirements\.approved \(bad_signature\) were ignored/);
  const st = await h.run('status');
  assert.match(st.out, /Requirements: NOT APPROVED, a record did not verify/);
});

test('a genuinely signed record for another project or another digest is not an approval', async () => {
  h = reqProject();
  await approve();
  const approved = events(h).find((e) => e.type === 'requirements.approved')!;
  editFile(h, REQ_FILE, (s) => s.replace('FR-1', 'FR-1').replace('says done.', 'says something else.'));
  await refused(['run', 'S1', '--yes-risk'], 'stale');
  // a record signed by the real key but for another project
  const signer = openApprovalSigner({ stateDir: stateDirFor(h) }); assert.ok(signer.ok);
  const other = { projectId: 'someone-else', approver: 'richard', approvalId: 'rq-x', at: 't', requirementsDigest: String(approved.data['requirementsDigest']) };
  const s = openRunStore(stateDirFor(h), h.clock); assert.ok(s.ok);
  s.value.append({ type: 'requirements.approved', runId: 'requirements', data: { ...other, approvalMac: signer.value.sign(requirementsApprovalPayload(other)) } });
  await refused(['run', 'S1', '--yes-risk'], 'stale');
});

test('a key nobody recorded makes the requirements approval unverifiable: refused, with the key repair', async () => {
  h = reqProject({ key: false });
  const stateDir = stateDirFor(h);
  const key = createApprovalKey({ stateDir }); assert.ok(key.ok); // a key that arcfactory init did not record
  const signer = openApprovalSigner({ stateDir }); assert.ok(signer.ok);
  const s = openRunStore(stateDir, h.clock); assert.ok(s.ok);
  // the real digest of the real file, signed with the unrecorded key
  const rec = { projectId: 'proj-cli', approver: 'richard', approvalId: 'rq-1', at: 't', requirementsDigest: requirementsDigest(reqFile() as never) };
  s.value.append({ type: 'requirements.approved', runId: 'requirements', data: { ...rec, approvalMac: signer.value.sign(requirementsApprovalPayload(rec)) } });
  const l = await refused(['run', 'S1', '--yes-risk'], 'forged');
  assert.match(l[0]!, /event \d+ requirements\.approved \(key_unrecorded\) was ignored: the approval key was not created by arcfactory init, or was replaced/);
  assert.match(l[4]!, /arcfactory init --rotate-key/);
});

test('a missing, unreadable or invalid file is refused as unreadable; an uncovered requirement as problems', async () => {
  h = reqProject({ file: null });
  const l = await refused(['run', 'S1', '--yes-risk'], 'unreadable');
  assert.match(l[0]!, /docs\/arcfactory\/requirements\.json does not exist\.$/);
  assert.match(l[4]!, /Fix docs\/arcfactory\/requirements\.json so that "arcfactory requirements check" passes/);
  h.write(REQ_FILE, '{ not json');
  await refused(['run', 'S1', '--yes-risk'], 'unreadable');
  h.write(REQ_FILE, JSON.stringify(reqFile()));
  await approve();
  rmSync(join(h.repo.root, REQ_FILE));
  await refused(['run', 'S1', '--yes-risk'], 'unreadable');
  h.cleanup();
  h = reqProject({ slice: { covers: ['FR-1'] } });
  const p = await refused(['run', 'S1', '--yes-risk'], 'problems');
  assert.match(p[0]!, /1 problem: AC-1 is covered by no slice/);
  assert.match(p[4]!, /^next: Run "arcfactory requirements check" and fix each listed problem/);
});

test('plan approval is still required independently: a Product map needs both signatures, in either order', async () => {
  h = reqProject({ mapOver: { size: 'product', trustBoundaries: ['not_applicable: nothing crosses a boundary'] } });
  await approve();
  // requirements approved, plan not: the controller's own plan refusal (a blocked run, exit 2) comes, not a launch
  const noPlan = await h.run('run', 'S1', '--yes-risk');
  assert.notEqual(noPlan.code, 0);
  assert.equal(h.calls.runnerRun, 0);
  assert.match(noPlan.out + noPlan.err, /plan revision 1 is not approved/);
  const plan = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(plan.code, 0, plan.err);
  const ok = await h.run('run', 'S1', '--yes-risk');
  assert.equal(ok.code, 0, ok.err + ok.out);
  h.cleanup();
  h = reqProject({ mapOver: { size: 'product', trustBoundaries: ['not_applicable: nothing crosses a boundary'] } });
  await h.run('plan', 'approve', '--as', 'richard', '--yes');
  await refused(['run', 'S1', '--yes-risk'], 'not_approved');
});

test('removing the opt-in from the map voids the plan approval; the requirements file alone approves nothing', async () => {
  h = reqProject({ mapOver: { size: 'product', trustBoundaries: ['not_applicable: nothing crosses a boundary'] } });
  const plan = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(plan.code, 0, plan.err);
  const mapPath = 'docs/arcfactory/map.json';
  editFile(h, mapPath, (s) => { const m = JSON.parse(s); delete m.requirements; for (const sl of m.slices) delete sl.covers; return `${JSON.stringify(m, null, 2)}\n`; });
  const r = await h.run('run', 'S1', '--yes-risk');
  assert.notEqual(r.code, 0);
  assert.equal(h.calls.runnerRun, 0);
  assert.match(r.out + r.err, /map\.json changed after revision 1 was approved|not approved/);
});

test('resume is gated like run: the same refusal, stage resume, before the prompt, with --inspect unaffected', async () => {
  h = reqProject({ boundary: 'none' });
  const s = openRunStore(stateDirFor(h), h.clock); assert.ok(s.ok);
  s.value.append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'guided' } });
  const l = await refused(['resume', '--yes-risk'], 'not_approved', 'resume');
  assert.match(l[4]!, /requirements approve/);
  assert.equal((await h.run('resume', '--inspect')).code, 0);
  await approve();
  const ok = await h.run('resume', '--yes-risk');
  assert.equal(ok.code, 0, ok.err + ok.out);
  assert.match(ok.out, /RUN: run-x \(resumed\)/);
});

test('a project that does not opt in is unaffected: no evidence is read, nothing about requirements is printed', async () => {
  h = reqProject();
  editFile(h, 'docs/arcfactory/map.json', (s) => { const m = JSON.parse(s); delete m.requirements; for (const sl of m.slices) delete sl.covers; return `${JSON.stringify(m, null, 2)}\n`; });
  rmSync(join(h.repo.root, REQ_FILE));
  const r = await h.run('run', 'S1', '--yes-risk');
  assert.equal(r.code, 0, r.err + r.out);
  assert.doesNotMatch(r.out + r.err, /requirements/i);
  assert.equal(countOf(h, 'requirements.approved'), 0);
});
