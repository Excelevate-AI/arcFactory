// A boundary receipt is judged by the scheme its own MAC names (docs/SIGNING.md): an Ed25519 receipt stands on its Ed25519 key id, and the HMAC key trust
// check (N10) applies to HMAC receipts only. Real keys, real signers, a real run log; a forged record is made by editing an event or by signing with another key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { buildReceipt, currentPassingReceipt, readBoundaryReceipts, receiptEvent } from '../../src/boundary/receipt.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import { createApprovalKey, ed25519ApprovalSigner, initApprovalKey, initSigningKey, loadEd25519Signer, openApprovalSigner, openApprovalVerifier, openEd25519Keys, openRunStore } from '../../src/store/index.ts';
import type { ApprovalSigner } from '../../src/store/index.ts';
import type { RunEvent } from '../../src/domain/types.ts';
import { rmRetry } from '../rm-retry.ts';
import { clock, createEd25519, edSigner, project, SEAL, select, T0 } from '../signing/helpers.ts';

const DIGEST = 'a'.repeat(64);
const DAY = 86_400_000;
const receipt = () => buildReceipt({ projectId: 'proj-1', runnerDigest: DIGEST, probes: PROBE_IDS.map((id) => ({ id, verdict: 'contained' as const })), checkedAt: new Date(T0), platform: 'linux', nodeVersion: 'v22.0.0' });

async function world(t: TestContext, o: { hmacRecorded: boolean; name?: string }) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'arcf-brcpt-ed-')));
  t.after(() => rmRetry(root));
  const stateDir = path.join(root, 'arcfactory', 'projects', o.name ?? 'proj-ab12cd34');
  if (o.hmacRecorded) assert.ok(initApprovalKey({ stateDir, clock }).ok);
  else assert.ok(createApprovalKey({ stateDir }).ok, 'an HMAC key arcfactory init did not record (N10)');
  const made = await initSigningKey({ stateDir, clock, seal: SEAL });
  assert.ok(made.ok && made.value.kind === 'created', made.ok ? made.value.kind : made.errors.join('; '));
  const store = openRunStore(stateDir, clock);
  assert.ok(store.ok);
  const loaded = await loadEd25519Signer({ stateDir, seal: SEAL });
  assert.ok(loaded.ok);
  const ed = ed25519ApprovalSigner(loaded.value.signer, openEd25519Keys({ stateDir }));
  const hmac = openApprovalSigner({ stateDir });
  assert.ok(hmac.ok);
  return {
    stateDir, ed, hmac: hmac.value,
    append: (signer: Pick<ApprovalSigner, 'sign'>) => { store.value.append(receiptEvent(signer, receipt())); },
    events: (): RunEvent[] => { const r = store.value.read(); assert.ok(r.ok); return r.value; },
    verifier: () => { const v = openApprovalVerifier({ stateDir }); assert.ok(v.ok); return v.value; },
  };
}

test('an Ed25519 receipt is believed when the Ed25519 key is recorded, even though the HMAC key was never recorded by init', async (t) => {
  const w = await world(t, { hmacRecorded: false });
  w.append(w.ed);
  const read = readBoundaryReceipts(w.events(), w.verifier());
  assert.deepEqual(read.forged, []);
  assert.equal(read.receipts.length, 1);
  const cur = currentPassingReceipt({ events: w.events(), projectId: 'proj-1', runnerDigest: DIGEST, now: new Date(Date.parse(T0) + DAY), verify: w.verifier() });
  assert.equal(cur.ok, true, cur.ok ? '' : cur.detail);
});

test('control: an HMAC receipt under the same unrecorded HMAC key is still refused (the N10 check still applies to HMAC)', async (t) => {
  const w = await world(t, { hmacRecorded: false });
  w.append(w.hmac);
  const read = readBoundaryReceipts(w.events(), w.verifier());
  assert.deepEqual(read.forged.map((f) => f.reason), ['key_unrecorded']);
  assert.equal(read.receipts.length, 0);
  assert.ok(read.keyProblem);
});

test('both schemes in one log are each judged by their own trust: the unrecorded HMAC receipt is refused, the Ed25519 one stands', async (t) => {
  const w = await world(t, { hmacRecorded: false });
  w.append(w.hmac);
  w.append(w.ed);
  const read = readBoundaryReceipts(w.events(), w.verifier());
  const [first, second] = w.events().filter((e) => e.type === 'boundary.receipt').map((e) => e.seq);
  assert.deepEqual(read.forged.map((f) => [f.seq, f.reason]), [[first, 'key_unrecorded']]);
  assert.deepEqual(read.receipts.map((r) => r.seq), [second]);
});

test('with a recorded HMAC key nothing changes: an HMAC receipt and an Ed25519 receipt are both believed', async (t) => {
  const w = await world(t, { hmacRecorded: true });
  w.append(w.hmac);
  w.append(w.ed);
  const read = readBoundaryReceipts(w.events(), w.verifier());
  assert.deepEqual(read.forged, []);
  assert.equal(read.receipts.length, 2);
});

test('an Ed25519 receipt signed by a key this project does not know is refused as key_unrecorded, and an edited one as bad_signature', async (t) => {
  const w = await world(t, { hmacRecorded: true });
  const other = await world(t, { hmacRecorded: true, name: 'proj-other0001' });
  w.append(other.ed); // valid signature, for a key id this project never recorded
  w.append(w.ed);
  const events = w.events();
  const [foreign, mine] = events.filter((e) => e.type === 'boundary.receipt').map((e) => e.seq);
  const tampered = events.map((e) => (e.seq === mine ? { ...e, data: { ...e.data, runnerDigest: 'b'.repeat(64) } } : e));
  const read = readBoundaryReceipts(tampered, w.verifier());
  assert.deepEqual(read.forged.map((f) => [f.seq, f.reason]), [[foreign, 'key_unrecorded'], [mine, 'bad_signature']]);
  assert.equal(read.receipts.length, 0);
  const cur = currentPassingReceipt({ events: tampered, projectId: 'proj-1', runnerDigest: DIGEST, now: new Date(Date.parse(T0) + DAY), verify: w.verifier() });
  assert.equal(cur.ok, false);
});

test('a verifier with no Ed25519 key (an older project) refuses an Ed25519 receipt without throwing', async (t) => {
  const w = await world(t, { hmacRecorded: true });
  w.append(w.ed);
  const events = w.events();
  const bare = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), 'arcf-brcpt-ed-'))), 'arcfactory', 'projects', 'proj-bare00001');
  t.after(() => rmRetry(path.resolve(bare, '..', '..', '..')));
  assert.ok(initApprovalKey({ stateDir: bare, clock }).ok);
  const v = openApprovalVerifier({ stateDir: bare });
  assert.ok(v.ok);
  const read = readBoundaryReceipts(events, v.value);
  assert.equal(read.receipts.length, 0);
  assert.deepEqual(read.forged.map((f) => f.reason), ['key_unrecorded']);
});

test('downgrade (review #3, D2): an HMAC receipt appended after the project selected Ed25519 is refused; one before the selection and an Ed25519 one stand', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const ed = await edSigner(p);
  const stamp = (signer: ApprovalSigner) => { p.store.append(receiptEvent(signer, receipt())); return p.events().at(-1)!.seq; };
  const before = stamp(p.hmac);
  await select(p, 'ed25519');
  const after = stamp(p.hmac);
  const good = stamp(ed);
  const v = openApprovalVerifier({ stateDir: p.stateDir });
  assert.ok(v.ok);
  const read = readBoundaryReceipts(p.events(), v.value);
  assert.deepEqual(read.forged.map((f) => [f.seq, f.reason]), [[after, 'scheme_downgrade']]);
  assert.deepEqual(read.receipts.map((r) => r.seq), [before, good]);
  // The only receipt is the HMAC one forged after the selection: nothing passes.
  const q = project(t, 'proj-cd34ef56');
  await createEd25519(q);
  await select(q, 'ed25519');
  q.store.append(receiptEvent(q.hmac, receipt()));
  const vq = openApprovalVerifier({ stateDir: q.stateDir });
  assert.ok(vq.ok);
  const cur = currentPassingReceipt({ events: q.events(), projectId: 'proj-1', runnerDigest: DIGEST, now: new Date(Date.parse(T0) + DAY), verify: vq.value });
  assert.equal(cur.ok, false);
  assert.equal(cur.ok ? '' : cur.reason, 'forged');
});
