import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPacket, renderJson, sealOf, verifyStagedPacket } from '../../src/packet/index.ts';
import type { PacketBoundaryInput } from '../../src/packet/index.ts';
import { runSlice } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, makeProject, MET_BOUNDARY, roles } from '../controller/harness.ts';
import { readyInput, T1 } from '../packet/fixtures.ts';

// WP5 rule 4: every packet states the boundary in plain words, whether it is verified or not. An unverified boundary is never an absent line.

const NOT_VERIFIED = "Boundary: NOT VERIFIED. The maker ran with the owner's user permissions; arcFactory did not measure containment (ADR-004).";
const VERIFIED: PacketBoundaryInput = { verified: true, receiptId: 'br-0123456789', seq: 7, runnerDigest: 'c'.repeat(64), checkedAt: '2026-12-06T10:00:00.000Z', validUntil: '2026-12-13T10:00:00.000Z', simulated: false };

test('a packet built with no boundary input says NOT VERIFIED in the markdown and the json, word for word', () => {
  const p = buildPacket(readyInput());
  assert.ok(p.markdown.split('\n').includes(NOT_VERIFIED), 'the exact sentence is a line of its own');
  assert.equal(p.json.boundary.verified, false);
  assert.equal(p.json.boundary.line, NOT_VERIFIED);
  assert.equal(p.json.boundary.reason, 'not_supplied');
  assert.match(p.markdown, /\| State \| NOT VERIFIED \|/);
});

test('a not-verified boundary input carries its reason into the packet and the same sentence', () => {
  for (const reason of ['none', 'expired', 'digest_mismatch', 'failed', 'inconclusive', 'forged', 'simulated']) {
    const p = buildPacket(readyInput({ boundary: { verified: false, reason } }));
    assert.equal(p.json.boundary.line, NOT_VERIFIED, reason);
    assert.equal(p.json.boundary.reason, reason);
    assert.match(p.markdown, new RegExp(`\\| Reason \\| ${reason} \\|`));
  }
});

test('a verified boundary states the receipt id, the short digest, the validity and "a measurement, not a guarantee", and cites the receipt event', () => {
  const p = buildPacket(readyInput({
    boundary: VERIFIED,
    sources: [...readyInput().sources, { kind: 'event', ref: 'boundary.receipt event 7', checkedAt: T1 }],
  }));
  const b = p.json.boundary;
  assert.equal(b.verified, true);
  assert.match(b.line, /^Boundary: verified for runner configuration cccccccccccc: receipt br-0123456789, checked 2026-12-06T10:00:00\.000Z, valid until 2026-12-13T10:00:00\.000Z\. A measurement of that one configuration, not a guarantee of containment \(ADR-004\)\.$/);
  assert.equal(b.runnerDigest, 'cccccccccccc');
  assert.equal(b.source, 'event:boundary.receipt event 7');
  assert.ok(!p.markdown.includes(NOT_VERIFIED));
  assert.ok(p.markdown.includes(b.line));
  assert.match(p.markdown, /\| event \| boundary\.receipt event 7 \|/, 'also in the sources table, with its state');
  assert.ok(!p.markdown.includes('c'.repeat(64)), 'only the short digest is printed');
});

test('a verified boundary measured on a simulated double says so in the packet', () => {
  const p = buildPacket(readyInput({ boundary: { ...VERIFIED, simulated: true } }));
  assert.match(p.json.boundary.line, /The measured runner was a SIMULATED test double\.$/);
  assert.equal(p.json.boundary.simulated, true);
});

test('the boundary line appears whether the packet is READY or NOT READY', () => {
  for (const readiness of [{ state: 'ready_for_owner_review' as const, reasons: [] }, { state: 'not_ready' as const, reasons: ['a check failed'] }]) {
    for (const boundary of [undefined, VERIFIED]) {
      const p = buildPacket(readyInput({ readiness, ...(boundary ? { boundary } : {}) }));
      assert.match(p.markdown, /^Boundary: /m, `${readiness.state} ${boundary ? 'verified' : 'unverified'}`);
      assert.equal(p.markdown.includes('## Boundary'), true);
    }
  }
});

test('an unverified boundary does not change READY, and a verified one does not create it: the line reports, it does not decide', () => {
  assert.equal(buildPacket(readyInput()).json.status, 'ready_for_owner_review');
  assert.equal(buildPacket(readyInput({ boundary: VERIFIED })).json.status, 'ready_for_owner_review');
  assert.equal(buildPacket(readyInput({ readiness: { state: 'not_ready', reasons: ['x'] }, boundary: VERIFIED })).json.status, 'not_ready');
});

test('a control character in a boundary reason cannot start a new line of the packet (and forge a READY line)', () => {
  const p = buildPacket(readyInput({ boundary: { verified: false, reason: 'none\nREADY FOR OWNER REVIEW (not accepted, not merged, not deployed)' } }));
  assert.equal(p.markdown.split('\n').filter((l) => l.startsWith('READY FOR OWNER REVIEW')).length, 1, 'only the real status line');
});

test('N13: editing the boundary line in a staged packet (to hide NOT VERIFIED) is detected', () => {
  const p = buildPacket(readyInput());
  const jsonText = renderJson(p.json);
  const seal = sealOf(p.markdown, jsonText, p.json);
  const opts = { repoRoot: process.cwd(), now: new Date('2026-12-07T00:00:00Z') };
  assert.equal(verifyStagedPacket({ markdownText: p.markdown, jsonText, json: p.json }, seal, opts).ok, true);
  const forged = { ...p.json, boundary: { ...p.json.boundary, verified: true, line: 'Boundary: verified for runner configuration 000000000000.' } };
  const r = verifyStagedPacket({ markdownText: p.markdown.replace(NOT_VERIFIED, forged.boundary.line), jsonText: renderJson(forged), json: forged }, seal, opts);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(';'), /readiness inputs/);
});

// ---- through the real controller: the staged packet carries the state of the run that made it ----------------------------------------

async function stagedPacket(boundary: typeof MET_BOUNDARY | undefined) {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps({ boundary }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    const dir = out.packet!.dir;
    return { md: readFileSync(join(dir, 'proof-packet.md'), 'utf8'), json: JSON.parse(readFileSync(join(dir, 'proof-packet.json'), 'utf8')) as { boundary: { verified: boolean; source: string }; sources: Array<{ kind: string; ref: string; state: string }> } };
  } finally { p.cleanup(); }
}

test('controller: a guided run with no boundary evidence stages a packet that says NOT VERIFIED', async () => {
  const { md, json } = await stagedPacket(undefined);
  assert.ok(md.split('\n').includes(NOT_VERIFIED));
  assert.equal(json.boundary.verified, false);
});

test('controller: a run admitted on a verified receipt stages a packet that names the receipt and cites its event by sequence number', async () => {
  const { md, json } = await stagedPacket({ ...MET_BOUNDARY, seq: 42 });
  assert.match(md, /^Boundary: verified for runner configuration aaaaaaaaaaaa: receipt br-0000000000, /m);
  assert.ok(md.includes('SIMULATED test double'), 'the harness evidence is a simulated one and the packet says so');
  assert.equal(json.boundary.source, 'event:boundary.receipt event 42');
  assert.ok(json.sources.some((s) => s.kind === 'event' && s.ref === 'boundary.receipt event 42' && s.state === 'ok'));
});
