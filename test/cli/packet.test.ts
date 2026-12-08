import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import { exportProject, makeHarness, withRun } from './helpers.ts';
import type { Harness } from './helpers.ts';

const DEST = 'docs/arcfactory/packets';

async function ranProject(): Promise<{ h: Harness; dest: string; head: string }> {
  const h = withRun();
  const dest = exportProject(h);
  const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(ran.code, 0, ran.err + ran.out);
  const head = (JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string } }).candidate.head;
  return { h, dest, head };
}

function events(h: Harness) {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  const s = openRunStore(dir.value, h.clock);
  assert.ok(s.ok);
  const r = s.value.read();
  assert.ok(r.ok);
  return r.value;
}

test('packet shows the staged manifest, and makes no model or network call', async () => {
  const { h, head } = await ranProject();
  try {
    const calls = { ...h.calls };
    const r = await h.run('packet');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`^PROOF PACKET: slice S1, candidate ${head.slice(0, 7)}, status ready_for_owner_review`));
    assert.match(r.out, /Manifest \(shown before anything leaves the private state\):/);
    assert.match(r.out, /proof-packet\.md  \d+ bytes  sha256 [0-9a-f]{12}/);
    assert.match(r.out, /proof-packet\.json  \d+ bytes/);
    assert.match(r.out, /Export with: arcfactory packet export <destination>/);
    assert.deepEqual(h.calls, calls);
    const none = makeHarness();
    try {
      none.write('.arcfactory/project.json', '{"projectId":"proj-cli","arcstackVersion":"1.2.3"}');
      const missing = await none.run('packet');
      assert.equal(missing.code, 1);
      assert.match(missing.err, /^error: no staged proof packet yet\nstage: packet\nwork changed: no\ncandidate: none\nnext: Run a slice first: arcfactory run <sliceId>\./);
    } finally { none.cleanup(); }
  } finally { h.cleanup(); }
});

test('packet export without an approval queues nothing new, writes nothing, and points at the waiting item', async () => {
  const { h, dest } = await ranProject();
  try {
    const r = await h.run('packet', 'export', DEST, '--yes');
    assert.equal(r.code, 2, r.err + r.out);
    assert.match(r.out, /waiting t-decision-1: export_packet needs an approval/);
    assert.match(r.out, /arcfactory approve t-decision-1 --as "<Name>"/);
    assert.equal(existsSync(dest), false);
    assert.equal(events(h).filter((e) => e.type === 'approval.waiting').length, 1);
  } finally { h.cleanup(); }
});

test('packet export shows the manifest and destination, needs confirmation, then writes with the recorded approval', async () => {
  const { h, dest, head } = await ranProject();
  try {
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
    const unconfirmed = await h.run('packet', 'export', DEST);
    assert.equal(unconfirmed.code, 1);
    assert.match(unconfirmed.out, /Export proof packet for slice S1 \(candidate [0-9a-f]{7}\) to docs\/arcfactory\/packets\/S1-[0-9a-f]{7}/);
    assert.match(unconfirmed.out, /proof-packet\.md/);
    assert.match(unconfirmed.err, /^error: export was not confirmed; nothing was written\nstage: export\nwork changed: no\ncandidate: [0-9a-f]{7}\nnext: /);
    assert.equal(existsSync(dest), false);

    const r = await h.run('packet', 'export', DEST, '--yes');
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(r.out.indexOf('proof-packet.md') < r.out.indexOf('exported:'));
    assert.match(r.out, new RegExp(`exported: docs/arcfactory/packets/S1-${head.slice(0, 7)}`));
    const written = join(dest, `S1-${head.slice(0, 7)}`);
    assert.equal((JSON.parse(readFileSync(join(written, 'proof-packet.json'), 'utf8')) as { status: string }).status, 'ready_for_owner_review');
    assert.ok(existsSync(join(written, 'manifest.json')));
    assert.ok(events(h).some((e) => e.type === 'packet.exported'));
  } finally { h.cleanup(); }
});

test('packet export --as records the approval inline, after the confirmation', async () => {
  const { h, dest, head } = await ranProject();
  try {
    const r = await h.run('packet', 'export', DEST, '--as', 'richard', '--yes');
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(existsSync(join(dest, `S1-${head.slice(0, 7)}`, 'proof-packet.md')));
    const granted = events(h).filter((e) => e.type === 'approval.granted' && (e.data['approval'] as { approver?: string } | undefined)?.approver === 'richard');
    assert.equal(granted.length, 1);
    const agent = await h.run('packet', 'export', DEST, '--as', 'controller', '--yes');
    assert.equal(agent.code, 1);
    assert.match(agent.err, /^error: approver "controller" is not a named human/);
  } finally { h.cleanup(); }
});

test('packet export refuses a destination that is not in the project policy, before any approval is asked for', async () => {
  const { h } = await ranProject();
  try {
    const before = events(h).length;
    const r = await h.run('packet', 'export', 'elsewhere/packets', '--as', 'richard', '--yes');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: destination elsewhere\/packets is not an approved export destination in \.arcfactory\/project\.json \(exportDestinations\)/);
    assert.match(r.err, /\nstage: export\nwork changed: no\n/);
    assert.equal(events(h).length, before);
    assert.equal(existsSync(join(h.repo.root, 'elsewhere')), false);
  } finally { h.cleanup(); }
});
