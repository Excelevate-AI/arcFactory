import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPacket, renderJson, sealOf, verifyStagedPacket } from '../../src/packet/index.ts';
import { readyInput } from './fixtures.ts';

const opts = { repoRoot: process.cwd(), now: new Date('2026-12-07T00:00:00Z') };

function staged() {
  const packet = buildPacket(readyInput());
  const jsonText = renderJson(packet.json);
  return { packet, markdownText: packet.markdown, jsonText, json: packet.json, seal: sealOf(packet.markdown, jsonText, packet.json) };
}

test('N13: the packet exactly as generated verifies against its recorded seal', () => {
  const s = staged();
  assert.equal(verifyStagedPacket(s, s.seal, opts).ok, true);
});

test('N13: an edited packet is refused even when nothing but the text changed, and a status edit is named as a readiness edit', () => {
  const s = staged();
  const md = verifyStagedPacket({ ...s, markdownText: `${s.markdownText}\nextra claim\n` }, s.seal, opts);
  assert.equal(md.ok, false);
  assert.match(md.ok ? '' : md.errors.join(';'), /differs from the one the run log recorded/);
  const flipped = { ...s.json, status: s.json.status === 'ready_for_owner_review' ? ('not_ready' as const) : ('ready_for_owner_review' as const) };
  const st = verifyStagedPacket({ ...s, json: flipped, jsonText: renderJson(flipped) }, s.seal, opts);
  assert.equal(st.ok, false);
  assert.match(st.ok ? '' : st.errors.join(';'), /readiness inputs/);
});

test('N13: no recorded seal (older log, missing event) means refuse, never trust the disk', () => {
  const s = staged();
  assert.equal(verifyStagedPacket(s, null, opts).ok, false);
  assert.equal(verifyStagedPacket(s, { packetDigest: s.seal.packetDigest }, opts).ok, false);
});
