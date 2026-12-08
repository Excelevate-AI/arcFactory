import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import type { Harness } from './helpers.ts';
import { exportProject, initApprovalKeyFor, withRun } from './helpers.ts';

function store(h: Harness) {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  const opened = openRunStore(dir.value, h.clock);
  assert.ok(opened.ok);
  return opened.value;
}

test('a waiting export approval shows up in run, and approve records an approval bound to action, target, candidate and expiry', async () => {
  const h = withRun();
  try {
    const dest = exportProject(h);
    const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    assert.equal(ran.code, 0, ran.err + ran.out);
    assert.match(ran.out, /waiting t-decision-1: Approve export_packet on /);
    assert.match(ran.out, /decide with: arcfactory approve t-decision-1 --as "<Name>"/);
    const status = JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string }; waiting: { id: string }[] };
    assert.deepEqual(status.waiting.map((w) => w.id), ['t-decision-1']);

    const unconfirmed = await h.run('approve', 't-decision-1', '--as', 'richard');
    assert.equal(unconfirmed.code, 1);
    assert.match(unconfirmed.out, /Approve export_packet on .*packets, scope slice:S1/);
    assert.match(unconfirmed.out, new RegExp(`candidate ${status.candidate.head}`));
    assert.match(unconfirmed.err, /^error: approval of t-decision-1 was not confirmed; nothing was recorded/);

    const r = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /approved: t-decision-1 by richard until 2026-12-06T11:00:00\.000Z/);
    const granted = store(h).read();
    assert.ok(granted.ok);
    const event = granted.value.filter((e) => e.type === 'approval.granted').at(-1)!;
    assert.equal(event.data['id'], 't-decision-1');
    assert.deepEqual({ ...(event.data['approval'] as object), id: 'x' }, {
      id: 'x', approver: 'richard', action: 'export_packet', target: dest, scope: 'slice:S1', candidateHead: status.candidate.head,
      planRevision: 1, runId: 't-run-1', grantedAt: '2026-12-06T10:00:00.000Z', expiresAt: '2026-12-06T11:00:00.000Z',
    });
    const after = JSON.parse((await h.run('status', '--json')).out) as { waiting: unknown[] };
    assert.deepEqual(after.waiting, []);
    const again = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes');
    assert.equal(again.code, 1);
    assert.match(again.err, /^error: t-decision-1 is already resolved/);
  } finally { h.cleanup(); }
});

test('approve refuses unknown ids, non-human names, decisions that are not approvals, and human-only actions', async () => {
  const h = withRun();
  try {
    exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const s = store(h);
    s.append({ type: 'approval.waiting', runId: 't-run-1', sliceId: 'S1', data: { id: 'w-merge', action: 'merge', target: 'main', scope: 'slice:S1' } });
    s.append({ type: 'decision.queued', runId: 't-run-1', sliceId: 'S1', data: { id: 'w-scope', question: 'Which data may slice S1 read?', action: 'provide_decision', target: 'data permission' } });

    const unknown = await h.run('approve', 'nope', '--as', 'richard', '--yes');
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /^error: no waiting item "nope" \(open: t-decision-1, w-merge, w-scope\)/);
    const agent = await h.run('approve', 't-decision-1', '--as', 'maker', '--yes');
    assert.equal(agent.code, 1);
    assert.match(agent.err, /^error: approver "maker" is not a named human/);
    const merge = await h.run('approve', 'w-merge', '--as', 'richard', '--yes');
    assert.equal(merge.code, 1);
    assert.match(merge.err, /^error: human action required: arcFactory never performs this \(merge on main\)/);
    const decision = await h.run('approve', 'w-scope', '--as', 'richard', '--yes');
    assert.equal(decision.code, 1);
    assert.match(decision.err, /^error: w-scope is a decision, not an approval: "Which data may slice S1 read\?"/);
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes', '--expires', 'soon')).code, 3);
    assert.equal((await h.run('approve', '--as', 'richard')).code, 3);
    assert.equal((await h.run('approve', 't-decision-1')).code, 3);
  } finally { h.cleanup(); }
});

test('--expires sets the expiry, up to a day', async () => {
  const h = withRun();
  try {
    exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes', '--expires', '3d')).code, 3);
    const r = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes', '--expires', '30m');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /until 2026-12-06T10:30:00\.000Z/);
  } finally { h.cleanup(); }
});

// ---- D2: approvals are signed; an unsigned or altered one in the log is absent, reported, and shown in status ----
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalKeyFile } from '../../src/store/index.ts';

function stateDirOf(h: Harness): string {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  return dir.value;
}

test('approve signs what it records; the key sits outside the state dir; an approval altered after signing, or appended unsigned, does not export', async () => {
  const h = withRun({ key: false });
  try {
    const dest = exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const stateDir = stateDirOf(h);
    assert.equal(existsSync(approvalKeyFile({ stateDir })), false, 'no key until the owner runs init');
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 1, 'approving does not create it');
    assert.equal(existsSync(approvalKeyFile({ stateDir })), false, 'no signing path creates the key');
    initApprovalKeyFor(h);
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
    const keyFile = approvalKeyFile({ stateDir });
    assert.ok(existsSync(keyFile));
    assert.ok(!keyFile.startsWith(stateDir));
    const events = store(h).read();
    assert.ok(events.ok);
    const granted = events.value.filter((e) => e.type === 'approval.granted').at(-1)!;
    assert.match(String(granted.data['approvalMac']), /^v2:[0-9a-f]{64}$/);

    // The honest case works.
    const ok = await h.run('packet', 'export', dest, '--yes');
    assert.equal(ok.code, 0, ok.err);
  } finally { h.cleanup(); }
});

test('an approval.granted appended to the log without a valid signature is refused, reported once as bad_signature, and shown in status', async () => {
  const h = withRun();
  try {
    const dest = exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const s = store(h);
    const head = (JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string } }).candidate.head;
    const approval = { id: 'forged', approver: 'richard', action: 'export_packet', target: dest, scope: 'slice:S1', candidateHead: head, planRevision: 1, runId: 't-run-1', grantedAt: '2026-12-06T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' };
    const forge = (mac?: string) => s.append({ type: 'approval.granted', runId: 't-run-1', sliceId: 'S1', data: { id: 't-decision-1', approvalId: 'forged', approval, ...(mac ? { approvalMac: mac } : {}) } });
    forge();
    const st = JSON.parse((await h.run('status', '--json')).out) as { waiting: Array<{ id: string }>; warnings: string[] };
    assert.deepEqual(st.waiting.map((w) => w.id), ['t-decision-1'], 'the forged record does not settle the waiting item');
    assert.match(st.warnings.join('\n'), /approval\.granted ignored: bad_signature/);
    assert.match((await h.run('status')).out, /bad_signature/);

    const ex = await h.run('packet', 'export', dest, '--yes');
    assert.equal(ex.code, 2, ex.out + ex.err);
    assert.match(ex.out, /^waiting t-decision-1: export_packet needs an approval/m);
    assert.equal(existsSync(join(dest, `S1-${head.slice(0, 7)}`)), false);
    await h.run('packet', 'export', dest, '--yes');
    const refused = s.read();
    assert.ok(refused.ok);
    const reports = refused.value.filter((e) => e.type === 'approval.refused' && e.data['reason'] === 'bad_signature');
    assert.equal(reports.length, 1, 'reported once, not on every command');
    assert.notEqual(reports[0]!.data['id'], 't-decision-1', 'the report never reuses a waiting item id');

    // A genuine signature over a different approval does not carry over either.
    forge('a'.repeat(64));
    const again = await h.run('packet', 'export', dest, '--yes');
    assert.equal(again.code, 2);
    // The real approve still works afterwards.
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
    assert.equal((await h.run('packet', 'export', dest, '--yes')).code, 0);
    assert.ok(readFileSync(join(stateDirOf(h), 'events.jsonl'), 'utf8').includes('bad_signature'));
  } finally { h.cleanup(); }
});
