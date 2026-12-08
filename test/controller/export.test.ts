import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Approval } from '../../src/domain/types.ts';
import { exportSlicePacket, runSlice } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makeProject, makerWrites, roles, T0 } from './harness.ts';

async function setup() {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, mode: 'autonomous' });
  const dest = join(p.repo.root, 'docs', 'arcfactory', 'packets');
  p.policy.exportDestinations = [dest];
  p.policy.allowDraftPr = false;
  const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
  const approval = (over: Partial<Approval> = {}): Approval => ({
    id: 'ap-x', approver: 'richard', action: 'export_packet', target: dest, scope: 'slice:S1', candidateHead: out.candidate!.head,
    planRevision: 1, runId: 'run-1', grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z', ...over,
  });
  return { p, out, dest, approval };
}

test('exporting a packet is gated: without an exact approval it waits and writes nothing', async () => {
  const { p, out, dest, approval } = await setup();
  try {
    assert.equal(out.waiting.length, 1);
    assert.equal(out.waiting[0]?.action, 'export_packet');
    const confirm = () => true;
    const none = await exportSlicePacket(p.deps(), out, { destination: dest, confirmManifest: confirm });
    assert.equal(none.status, 'waiting');
    for (const wrong of [approval({ target: join(dest, 'other') }), approval({ candidateHead: 'c'.repeat(40) }), approval({ approver: 'model' })]) {
      const r = await exportSlicePacket(p.deps(), out, { destination: dest, approval: wrong, confirmManifest: confirm });
      assert.equal(r.status, 'waiting');
    }
    assert.equal(existsSync(dest), false);
    assert.equal(p.types('run-1').filter((t) => t === 'approval.waiting').length, 5);
  } finally { p.cleanup(); }
});

test('with an exact approval and a confirmed manifest the packet is exported once, with its effect recorded', async () => {
  const { p, out, dest, approval } = await setup();
  try {
    let shown: string[] = [];
    const r = await exportSlicePacket(p.deps(), out, {
      destination: dest, approval: approval(), confirmManifest: (m) => { shown = m.files.map((f) => f.path); return true; },
    });
    assert.equal(r.status, 'exported');
    assert.deepEqual(shown, ['proof-packet.md', 'proof-packet.json']);
    const written = join(dest, `S1-${out.candidate!.head.slice(0, 7)}`);
    assert.equal(JSON.parse(readFileSync(join(written, 'proof-packet.json'), 'utf8')).status, 'ready_for_owner_review');
    assert.ok(existsSync(join(written, 'manifest.json')));
    const types = p.types('run-1');
    assert.ok(types.includes('approval.granted'));
    assert.ok(types.indexOf('effect.intended') < types.indexOf('packet.exported'));
    const pending = p.store.pendingEffects();
    assert.ok(pending.ok && pending.value.length === 0);
    assert.equal(p.store.inspectWriterLock().state, 'free');
  } finally { p.cleanup(); }
});

test('a declined manifest or an unapproved destination writes nothing', async () => {
  const { p, out, dest, approval } = await setup();
  try {
    const declined = await exportSlicePacket(p.deps(), out, { destination: dest, approval: approval(), confirmManifest: () => false });
    assert.equal(declined.status, 'refused');
    assert.match(declined.status === 'refused' ? declined.reasons.join(' ') : '', /manifest not confirmed/);
    const elsewhere = join(p.repo.root, 'not-approved');
    const bad = await exportSlicePacket(p.deps(), out, { destination: elsewhere, approval: approval({ target: elsewhere }), confirmManifest: () => true });
    assert.equal(bad.status, 'refused');
    assert.match(bad.status === 'refused' ? bad.reasons.join(' ') : '', /not inside an approved export destination/);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(elsewhere), false);
    const pending = p.store.pendingEffects();
    assert.ok(pending.ok && pending.value.length === 0);
  } finally { p.cleanup(); }
});
