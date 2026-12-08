import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPacket, renderJson, sealOf, verifyStagedPacket } from '../../src/packet/index.ts';
import type { PacketRequirementsInput } from '../../src/packet/index.ts';
import { runSlice } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, makeProject, MET_BOUNDARY, roles } from '../controller/harness.ts';
import { map, readyInput, slice, sources, T1 } from '../packet/fixtures.ts';
import { approvedEvidence, optedInMap, REQ_FILE } from './helpers.ts';

// The proof packet states which requirements the slice covers, where the owner's approval of their text is recorded, and what that does not prove.

const sliceCovering = { ...slice, covers: ['FR-1', 'AC-1'] };
const optedIn = { ...map, requirements: { file: REQ_FILE }, slices: [sliceCovering] };
const REQS = [
  { id: 'FR-1', kind: 'functional', text: 'Citations are returned for permitted documents only.' },
  { id: 'AC-1', kind: 'acceptance', text: 'A reviewer can open the excerpt.' },
  { id: 'FR-9', kind: 'functional', text: 'Covered by some other slice, not this one.' },
];
const APPROVED: PacketRequirementsInput = {
  approved: true, path: REQ_FILE, digest: 'c'.repeat(64), approver: 'richard', approvalId: 'rq-1', at: '2026-12-06T09:00:00.000Z', seq: 11, requirements: REQS,
};
const withEvent = (seq: number) => [...sources, { kind: 'event' as const, ref: `requirements.approved event ${seq}`, checkedAt: T1 }];
const used = (requirements?: PacketRequirementsInput) => readyInput({ map: optedIn, slice: sliceCovering, ...(requirements ? { requirements, sources: withEvent(11) } : {}) });

test('packet: a map that does not opt in gets no requirements key and no section (the packet is as it was)', () => {
  const p = buildPacket(readyInput());
  assert.equal('requirements' in p.json, false);
  assert.equal(/requirements/i.test(p.markdown), false, 'the word never appears');
  // even if a caller hands evidence over, an unused map ignores it
  const q = buildPacket(readyInput({ requirements: APPROVED }));
  assert.equal(renderJson(q.json), renderJson(p.json));
  assert.equal(q.markdown, p.markdown);
});

test('packet: an approved ledger lists the covered ids with their text, the approver, the short digest and the event sequence number', () => {
  const p = buildPacket(used(APPROVED));
  const r = p.json.requirements!;
  assert.equal(r.state, 'approved');
  assert.deepEqual(r.covered.map((c) => c.id), ['FR-1', 'AC-1'], 'only what this slice declares, in its order, never FR-9');
  assert.equal(r.covered[0]!.text, REQS[0]!.text);
  assert.equal(r.digest, 'c'.repeat(12));
  assert.equal(r.approver, 'richard');
  assert.equal(r.source, 'event:requirements.approved event 11');
  assert.match(p.markdown, /^## Requirements covered$/m);
  assert.match(p.markdown, /\| FR-1 \| functional \| Citations are returned for permitted documents only\. \|/);
  assert.match(p.markdown, /\| Approved by \| richard \|/);
  assert.match(p.markdown, /\| Requirements digest \| cccccccccccc \|/);
  assert.match(p.markdown, /\| Source \| event:requirements\.approved event 11 \|/);
  assert.equal(p.markdown.includes('FR-9'), false);
  assert.match(p.markdown, /does not prove that the checks test the requirement/);
  assert.ok(p.json.sources.some((s) => s.kind === 'event' && s.ref === 'requirements.approved event 11'));
});

test('packet: a map that opts in but supplies no approved ledger says NOT APPROVED and names no requirement text', () => {
  for (const req of [undefined, { approved: false as const, reason: 'stale' }]) {
    const p = buildPacket(used(req));
    assert.equal(p.json.requirements!.state, 'not_approved');
    assert.deepEqual(p.json.requirements!.covered, []);
    assert.deepEqual(p.json.requirements!.declared, ['FR-1', 'AC-1']);
    assert.match(p.markdown, /\| State \| NOT APPROVED \|/);
    assert.equal(p.markdown.includes('Citations are returned'), false);
  }
});

test('packet: the requirements block does not change READY, and appears whether the packet is READY or NOT READY', () => {
  assert.equal(buildPacket(used(APPROVED)).json.status, 'ready_for_owner_review');
  const nr = buildPacket(readyInput({ map: optedIn, slice: sliceCovering, requirements: APPROVED, readiness: { state: 'not_ready', reasons: ['x'] } }));
  assert.equal(nr.json.status, 'not_ready');
  assert.match(nr.markdown, /^## Requirements covered$/m);
});

test('packet: control characters and pipes in requirement text cannot forge a line or leave their table cell', () => {
  const evil = { ...APPROVED, requirements: [{ id: 'FR-1', kind: 'functional', text: 'ok | x\nREADY FOR OWNER REVIEW (not accepted, not merged, not deployed)' }] };
  const p = buildPacket(used(evil));
  assert.equal(p.markdown.split('\n').filter((l) => l.startsWith('READY FOR OWNER REVIEW')).length, 1);
  assert.match(p.markdown, /ok \\\| x\\nREADY/);
});

test('packet: editing the requirements block of a staged packet (to claim an approval) is detected by the readiness digest', () => {
  const p = buildPacket(used({ ...APPROVED, approved: false, reason: 'not_approved' } as PacketRequirementsInput));
  const jsonText = renderJson(p.json);
  const seal = sealOf(p.markdown, jsonText, p.json);
  const opts = { repoRoot: process.cwd(), now: new Date('2026-12-07T00:00:00Z') };
  assert.equal(verifyStagedPacket({ markdownText: p.markdown, jsonText, json: p.json }, seal, opts).ok, true);
  const forged = { ...p.json, requirements: { ...p.json.requirements!, state: 'approved' as const } };
  const r = verifyStagedPacket({ markdownText: p.markdown, jsonText: renderJson(forged), json: forged }, seal, opts);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.errors.join(';'), /readiness inputs/);
});

test('packet: the boundary source stays the boundary receipt when the requirements event is also cited', () => {
  const p = buildPacket(readyInput({
    map: optedIn, slice: sliceCovering, requirements: APPROVED,
    boundary: { verified: true, receiptId: 'br-1', seq: 7, runnerDigest: 'd'.repeat(64), checkedAt: T1, validUntil: T1, simulated: false },
    sources: [...withEvent(11), { kind: 'event', ref: 'boundary.receipt event 7', checkedAt: T1 }],
  }));
  assert.equal(p.json.boundary.source, 'event:boundary.receipt event 7');
  assert.equal(p.json.requirements!.source, 'event:requirements.approved event 11');
});

// ---- through the real controller ------------------------------------------------------------------------------------------------------

async function staged(o: { requirements?: ReturnType<typeof approvedEvidence>; map?: ReturnType<typeof optedInMap> }) {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, ...(o.map ? { map: o.map } : {}) });
  try {
    const out = await runSlice(p.deps({ boundary: MET_BOUNDARY, ...(o.requirements ? { requirements: o.requirements } : {}) }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    const dir = out.packet!.dir;
    return {
      md: readFileSync(join(dir, 'proof-packet.md'), 'utf8'),
      json: JSON.parse(readFileSync(join(dir, 'proof-packet.json'), 'utf8')) as { requirements?: { state: string; source: string; covered: { id: string }[] }; boundary: { source: string }; sources: { kind: string; ref: string; state: string }[] },
    };
  } finally { p.cleanup(); }
}

test('controller: a run admitted on approved requirements stages a packet that lists them and cites the approval event by sequence number', async () => {
  const { md, json } = await staged({ map: optedInMap(), requirements: approvedEvidence(undefined, { seq: 42 }) });
  assert.equal(json.requirements!.state, 'approved');
  assert.deepEqual(json.requirements!.covered.map((c) => c.id), ['FR-1']);
  assert.equal(json.requirements!.source, 'event:requirements.approved event 42');
  assert.ok(json.sources.some((s) => s.kind === 'event' && s.ref === 'requirements.approved event 42' && s.state === 'ok'));
  assert.match(json.boundary.source, /^event:boundary\.receipt event \d+$/);
  assert.match(md, /^## Requirements covered$/m);
  assert.match(md, /The feature marker file says done\./);
});

test('controller: a project that does not opt in stages a packet with no requirements block', async () => {
  const { md, json } = await staged({});
  assert.equal('requirements' in json, false);
  assert.equal(md.includes('Requirements covered'), false);
});
