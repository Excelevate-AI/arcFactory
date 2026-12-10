import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { generateSigningKeyPair, keyIdOf, PUBLIC_KEY_FILE, SEALED_KEY_FILE, signerFromPrivateKey } from '../../src/seal/index.ts';
import { formatEd25519Mac, parseMac, readSchemeTimeline } from '../../src/domain/signingScheme.ts';
import { approvalSignedPayload, judgeSuiteApprovalPayload, planApprovalPayload, readApprovalLedger, requirementsApprovalPayload, signatureCheckFor } from '../../src/policy/index.ts';
import type { PlanApprovalRecord } from '../../src/policy/index.ts';
import { ed25519MacOf, openApprovalSigner, openApprovalVerifier, signingKeyDir, verifyEd25519Mac } from '../../src/store/index.ts';
import { approvePlan, clock, createEd25519, edited, edSigner, ledgerOf, loadSigner, project, select, T0 } from './helpers.ts';

// ---- the wire format -----------------------------------------------------------------------------------------------------------

test('a MAC string says which scheme it is: HMAC v2, Ed25519 with a key id, or neither', () => {
  const id = 'ab'.repeat(32);
  const sig = Buffer.alloc(64, 1).toString('base64');
  assert.deepEqual(parseMac(`v2:${'cd'.repeat(32)}`), { scheme: 'hmac' });
  assert.deepEqual(parseMac(formatEd25519Mac(id, sig)), { scheme: 'ed25519', keyId: id, signature: sig });
  for (const bad of [undefined, null, 7, '', 'v1:abc', `v2:${'cd'.repeat(31)}`, `v2:${'CD'.repeat(32)}`, `ed25519:v1:${id}:short`, `ed25519:v2:${id}:${sig}`, `ed25519:v1:${id.slice(2)}:${sig}`, `ed25519:v1:${id}:${sig.slice(0, -1)}`, ` v2:${'cd'.repeat(32)}`]) {
    assert.deepEqual(parseMac(bad), { scheme: null }, String(bad));
  }
});

test('the HMAC format is unchanged: a frozen vector made with the same domain and canonical JSON still verifies', (t) => {
  const p = project(t);
  // The key is whatever init generated; recompute the documented MAC independently and compare with what the signer produces.
  const keyHex = readFileSync(path.join(path.dirname(path.dirname(p.stateDir)), 'keys', `${path.basename(p.stateDir)}.key`), 'utf8').trim();
  const value = { format: 'arcfactory.plan.approval/2', projectId: 'p', revision: 1, approver: 'richard', approvalId: 'a', at: T0, mapDigest: '0'.repeat(64) };
  const independent = `v2:${createHmac('sha256', Buffer.from(keyHex, 'hex')).update('arcfactory.approval.mac/2\n').update(JSON.stringify({ approvalId: 'a', approver: 'richard', at: T0, format: 'arcfactory.plan.approval/2', mapDigest: '0'.repeat(64), projectId: 'p', revision: 1 })).digest('hex')}`;
  assert.equal(p.hmac.sign(value), independent);
  const v = openApprovalVerifier({ stateDir: p.stateDir });
  assert.ok(v.ok);
  assert.equal(v.value.verify(value, independent), true);
});

// ---- Ed25519 sign and verify ----------------------------------------------------------------------------------------------------

test('an Ed25519 MAC carries its key id and verifies from the public key alone', async (t) => {
  const p = project(t);
  const { keyId, publicKeyPem } = await createEd25519(p);
  const { signer } = await loadSigner(p);
  const value = { a: 1, b: ['x'], c: undefined };
  const mac = ed25519MacOf(signer, value);
  assert.equal(parseMac(mac).scheme, 'ed25519');
  assert.ok(mac.startsWith(`ed25519:v1:${keyId}:`));
  // Only the public key: no sealed file, no run log, no project directory.
  assert.equal(verifyEd25519Mac(value, mac, [publicKeyPem]), true);
  assert.equal(verifyEd25519Mac(JSON.parse(JSON.stringify(value)), mac, [publicKeyPem]), true, 'the stored (JSON) form verifies as the in-memory form did');
  assert.equal(verifyEd25519Mac({ ...value, a: 2 }, mac, [publicKeyPem]), false);
  assert.equal(verifyEd25519Mac(value, mac, [generateSigningKeyPair().publicKeyPem]), false, 'another key id is unknown');
  assert.equal(verifyEd25519Mac(value, mac, []), false);
  assert.equal(verifyEd25519Mac(value, 'v2:' + '0'.repeat(64), [publicKeyPem]), false, 'an HMAC string is not an Ed25519 MAC');
  // The key id in the string is part of what is checked: the same signature under a different key id does not verify against the real key.
  assert.equal(verifyEd25519Mac(value, mac.replace(keyId, 'f'.repeat(64)), [publicKeyPem]), false, 'a swapped key id');
  assert.equal(verifyEd25519Mac(value, mac.replace(keyId, 'f'.repeat(64)), [publicKeyPem, generateSigningKeyPair().publicKeyPem]), false, 'a swapped key id, with more keys to try');
});

test('a project verifier needs only the public key file and the creation record: the sealed private key can be absent', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const signer = await edSigner(p);
  const event = approvePlan(p, signer, 1);
  // A verifier's machine: copy ONLY the public key and the log into a fresh layout. No sealed key, no HMAC key.
  const other = project(t, 'proj-ab12cd34');
  rmSync(path.join(path.dirname(path.dirname(other.stateDir)), 'keys'), { recursive: true, force: true });
  const dir = signingKeyDir({ stateDir: other.stateDir });
  mkdirSync(dir, { recursive: true });
  copyFileSync(path.join(signingKeyDir({ stateDir: p.stateDir }), PUBLIC_KEY_FILE), path.join(dir, PUBLIC_KEY_FILE));
  copyFileSync(path.join(p.stateDir, 'events.jsonl'), path.join(other.stateDir, 'events.jsonl'));
  assert.deepEqual(readdirSync(dir), [PUBLIC_KEY_FILE]);
  const v = openApprovalVerifier({ stateDir: other.stateDir });
  assert.ok(v.ok, 'no HMAC key is needed to verify Ed25519 records');
  assert.equal(v.value.fingerprint, null);
  const ledger = readApprovalLedger(p.events(), signatureCheckFor(v.value));
  assert.deepEqual(ledger.planApprovals.map((r) => r.revision), [1]);
  assert.equal(event.type, 'plan.approved');
  // And nothing can sign there.
  assert.equal(openApprovalSigner({ stateDir: other.stateDir }).ok, false);
});

// ---- the default, and mixed ledgers ---------------------------------------------------------------------------------------------

test('opt-in is off by default: with no selection the scheme is hmac, even with an Ed25519 key in place', async (t) => {
  const p = project(t);
  assert.equal(ledgerOf(p).signingScheme, 'hmac');
  await createEd25519(p);
  const ledger = ledgerOf(p);
  assert.equal(ledger.signingScheme, 'hmac', 'creating the key does not select it');
  assert.deepEqual(readSchemeTimeline(p.events(), () => true).selections, []);
});

test('a mixed ledger: an HMAC record, then Ed25519 records, all verify together; the HMAC one never stops verifying', async (t) => {
  const p = project(t);
  approvePlan(p, p.hmac, 1);
  await createEd25519(p);
  await select(p, 'ed25519');
  const ed = await edSigner(p);
  approvePlan(p, ed, 2);
  approvePlan(p, ed, 3);
  const ledger = ledgerOf(p);
  assert.deepEqual(ledger.planApprovals.map((r) => r.revision), [1, 2, 3]);
  assert.deepEqual(ledger.forgedPlans, []);
  assert.equal(ledger.signingScheme, 'ed25519');
  assert.equal(ledger.keyProblem, null);
  // The HMAC key's own trust is irrelevant to an Ed25519 record: a replaced HMAC key voids the HMAC record only.
  const swapped = p.events().filter((e) => e.type !== 'key.created');
  const l2 = ledgerOf(p, swapped);
  assert.ok(l2.keyProblem !== null);
  assert.deepEqual(l2.planApprovals.map((r) => r.revision), [2, 3], 'Ed25519 records stand without the HMAC key record');
  assert.deepEqual(l2.forgedPlans.map((f) => f.reason), ['key_unrecorded']);
});

test('Ed25519 approval.granted and the other approval kinds verify the same way', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  const ed = await edSigner(p);
  const approval = { id: 'ap-1', approver: 'richard', action: 'export_packet', target: '/x', scope: 'slice:S1', runId: 'r1', grantedAt: T0, expiresAt: new Date(Date.parse(T0) + 3_600_000).toISOString() };
  const data = { id: 'w-1', approvalId: 'ap-1', action: 'export_packet', target: '/x', approval };
  p.store.append({ type: 'approval.granted', runId: 'r1', sliceId: 'S1', data: { ...data, approvalMac: ed.sign(approvalSignedPayload(data)) } });
  const rq = { projectId: 'proj-1', approver: 'richard', approvalId: 'rq-1', at: T0, requirementsDigest: 'd'.repeat(64) };
  const js = { projectId: 'proj-1', suiteId: 's1', suiteDigest: 'e'.repeat(64), approver: 'richard', approvalId: 'js-1', at: T0 };
  p.store.append({ type: 'requirements.approved', runId: 'requirements', data: { ...rq, approvalMac: ed.sign(requirementsApprovalPayload(rq)) } });
  p.store.append({ type: 'judge.suite.approved', runId: 'judge', data: { ...js, approvalMac: ed.sign(judgeSuiteApprovalPayload(js)) } });
  const ledger = ledgerOf(p);
  assert.deepEqual(ledger.approvals.map((a) => a.id), ['ap-1']);
  assert.deepEqual(ledger.requirementsApprovals.map((r) => r.approvalId), ['rq-1']);
  assert.deepEqual(ledger.judgeSuiteApprovals.map((r) => r.approvalId), ['js-1']);
  assert.deepEqual([ledger.forged, ledger.forgedRequirements, ledger.forgedJudgeSuites], [[], [], []]);
});

// ---- tamper ---------------------------------------------------------------------------------------------------------------------

test('tamper: a changed payload, a changed signature, a swapped key id and a swapped scheme are all refused', async (t) => {
  const p = project(t);
  const { keyId } = await createEd25519(p);
  await select(p, 'ed25519');
  const ed = await edSigner(p);
  const good = approvePlan(p, ed, 1);
  const hmacGood = approvePlan(p, p.hmac, 2); // an HMAC mac, to relabel; it is itself refused (after the selection), that is not what is under test
  const all = p.events();
  assert.deepEqual(ledgerOf(p, all.filter((e) => e.seq !== hmacGood.seq)).planApprovals.map((r) => r.revision), [1]);
  const mac = good.data['approvalMac'] as string;
  const flip = (s: string): string => `${s.slice(0, -4)}${s.at(-4) === 'A' ? 'B' : 'A'}${s.slice(-3)}`;
  const other = signerFromPrivateKey(generateSigningKeyPair().privateKeyPem);
  const cases: Array<[string, (d: Record<string, unknown>) => void, string]> = [
    ['payload: the approver', (d) => { d['approver'] = 'mallory'; }, 'bad_signature'],
    ['payload: the revision', (d) => { d['revision'] = 99; }, 'bad_signature'],
    ['payload: the map digest', (d) => { d['mapDigest'] = 'f'.repeat(64); }, 'bad_signature'],
    ['signature: one character flipped', (d) => { d['approvalMac'] = flip(mac); }, 'bad_signature'],
    ['signature: removed', (d) => { delete d['approvalMac']; }, 'bad_signature'],
    ['key id: swapped for another valid-looking id', (d) => { d['approvalMac'] = mac.replace(keyId, keyIdOf(generateSigningKeyPair().publicKeyPem)); }, 'key_unrecorded'],
    ['key id: swapped for an all-zero id', (d) => { d['approvalMac'] = mac.replace(keyId, '0'.repeat(64)); }, 'key_unrecorded'],
    ['key id: signed by a different key that names itself', (d) => { d['approvalMac'] = ed25519MacOf(other, planApprovalPayload(d as unknown as PlanApprovalRecord)); }, 'key_unrecorded'],
    ['scheme: relabelled as HMAC (v2 + the signature digest)', (d) => { d['approvalMac'] = `v2:${Buffer.from(mac.split(':')[3]!, 'base64').subarray(0, 32).toString('hex')}`; }, 'scheme_downgrade'],
    ['scheme: an HMAC mac relabelled as Ed25519', (d) => { d['approvalMac'] = `ed25519:v1:${keyId}:${Buffer.from((hmacGood.data['approvalMac'] as string).slice(3), 'hex').toString('base64').padEnd(86, 'A')}==`; }, 'bad_signature'],
    ['scheme: an unknown scheme prefix', (d) => { d['approvalMac'] = mac.replace('ed25519:v1:', 'ed25519:v2:'); }, 'bad_signature'],
  ];
  for (const [name, edit, reason] of cases) {
    const ledger = ledgerOf(p, edited(all, good.seq, edit));
    assert.ok(!ledger.planApprovals.some((r) => r.revision === 1 || r.revision === 99), `${name}: not believed`);
    assert.equal(ledger.forgedPlans.find((f) => f.seq === good.seq)?.reason, reason, name);
  }
  // The untampered record is believed.
  assert.ok(ledgerOf(p, all).planApprovals.some((r) => r.revision === 1));
});

test('tamper: moving an Ed25519 signature onto another record of the same project fails (the payload is bound)', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const ed = await edSigner(p);
  const a = approvePlan(p, ed, 1);
  const b = approvePlan(p, ed, 2);
  const swapped = edited(p.events(), b.seq, (d) => { d['approvalMac'] = a.data['approvalMac']; });
  assert.deepEqual(ledgerOf(p, swapped).planApprovals.map((r) => r.revision), [1]);
});

test('an Ed25519 signature made for the plan-approval payload is not a signature for the requirements payload (formats are separate)', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const ed = await edSigner(p);
  const plan = approvePlan(p, ed, 1);
  const rq = { projectId: 'proj-1', approver: 'richard', approvalId: 'rq-9', at: T0, requirementsDigest: 'd'.repeat(64) };
  p.store.append({ type: 'requirements.approved', runId: 'requirements', data: { ...rq, approvalMac: plan.data['approvalMac'] } });
  assert.deepEqual(ledgerOf(p).requirementsApprovals, []);
});

// ---- unknown key ids ------------------------------------------------------------------------------------------------------------

test('an Ed25519 record whose key id is unknown is rejected, even though its signature is valid for the key it names', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const rogue = signerFromPrivateKey(generateSigningKeyPair().privateKeyPem);
  const record: PlanApprovalRecord = { projectId: 'proj-1', revision: 7, approver: 'richard', approvalId: 'rogue-1', at: T0, mapDigest: 'a'.repeat(64) };
  p.store.append({ type: 'plan.approved', runId: 'plan-r7', data: { ...record, approvalMac: ed25519MacOf(rogue, planApprovalPayload(record)) } });
  const ledger = ledgerOf(p);
  assert.deepEqual(ledger.planApprovals, []);
  assert.deepEqual(ledger.forgedPlans.map((f) => f.reason), ['key_unrecorded']);
  // The same signature DOES verify against its own public key: it is the key id, not the cryptography, that is refused.
  assert.equal(verifyEd25519Mac(planApprovalPayload(record), p.events().at(-1)!.data['approvalMac'], [rogue.publicKeyPem]), true);
});

test('a key pair that keys init did not record is not trusted: a public key file alone does not make a key id known', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const ed = await edSigner(p);
  approvePlan(p, ed, 1);
  // A second project directory that holds the SAME key files but whose log has no creation record for them.
  const q = project(t, 'proj-cd34ef56');
  const dir = signingKeyDir({ stateDir: q.stateDir });
  mkdirSync(dir, { recursive: true });
  for (const f of [PUBLIC_KEY_FILE, SEALED_KEY_FILE]) copyFileSync(path.join(signingKeyDir({ stateDir: p.stateDir }), f), path.join(dir, f));
  const v = openApprovalVerifier({ stateDir: q.stateDir });
  assert.ok(v.ok);
  const ledger = readApprovalLedger(p.events().filter((e) => e.type !== 'signing.key.created'), signatureCheckFor(v.value));
  assert.deepEqual(ledger.planApprovals, []);
  assert.deepEqual(ledger.forgedPlans.map((f) => f.reason), ['key_unrecorded']);
});

// ---- downgrade protection -------------------------------------------------------------------------------------------------------

test('downgrade: once Ed25519 is selected, an HMAC record appended later is not believed, whatever it is; earlier HMAC records stay valid', async (t) => {
  const p = project(t);
  approvePlan(p, p.hmac, 1);
  await createEd25519(p);
  await select(p, 'ed25519');
  approvePlan(p, p.hmac, 2);
  const approval = { id: 'ap-d', approver: 'richard', action: 'export_packet', target: '/x', scope: 'slice:S1', runId: 'r1', grantedAt: T0, expiresAt: new Date(Date.parse(T0) + 3_600_000).toISOString() };
  const data = { id: 'w-d', approvalId: 'ap-d', action: 'export_packet', target: '/x', approval };
  p.store.append({ type: 'approval.granted', runId: 'r1', sliceId: 'S1', data: { ...data, approvalMac: p.hmac.sign(approvalSignedPayload(data)) } });
  const ledger = ledgerOf(p);
  assert.deepEqual(ledger.planApprovals.map((r) => r.revision), [1], 'the older HMAC approval is still valid');
  assert.deepEqual(ledger.forgedPlans.map((f) => f.reason), ['scheme_downgrade']);
  assert.deepEqual(ledger.approvals, []);
  assert.deepEqual(ledger.forged.map((f) => f.reason), ['scheme_downgrade']);
});

test('downgrade: the owner can return to hmac only by a selection signed with the Ed25519 key; HMAC records after it verify again', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  approvePlan(p, p.hmac, 1); // refused
  await select(p, 'hmac');
  approvePlan(p, p.hmac, 2); // allowed again
  await select(p, 'ed25519');
  approvePlan(p, p.hmac, 3); // refused again
  const ledger = ledgerOf(p);
  assert.deepEqual(ledger.planApprovals.map((r) => r.revision), [2]);
  assert.deepEqual(ledger.forgedPlans.map((f) => f.reason), ['scheme_downgrade', 'scheme_downgrade']);
  assert.equal(ledger.signingScheme, 'ed25519');
});

test('downgrade: a selection cannot be forged, edited or replayed to switch back', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const first = await select(p, 'ed25519');
  const back = await select(p, 'hmac');
  await select(p, 'ed25519'); // the owner opts in again: ordinal 3
  const base = p.events();
  const opened = openApprovalVerifier({ stateDir: p.stateDir });
  assert.ok(opened.ok);
  const timeline = (events: typeof base) => readSchemeTimeline(events, (payload, mac) => opened.value.verify(payload, mac));
  assert.equal(timeline(base).current, 'ed25519');
  // 1. Replay the old, validly signed "hmac" selection (ordinal 2) at the end of the log.
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { ...back.data } });
  let t1 = timeline(p.events());
  assert.equal(t1.current, 'ed25519', 'a replayed selection is out of sequence');
  assert.match(t1.ignored.at(-1)!.reason, /out of sequence/);
  // 2. A hand-written selection with an HMAC mac, with no mac, and with the scheme edited after signing.
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { scheme: 'hmac', ordinal: 4, keyId: first.data['keyId'], at: T0, selectionMac: p.hmac.sign({ x: 1 }) } });
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { scheme: 'hmac', ordinal: 4, keyId: first.data['keyId'], at: T0 } });
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { ...first.data, ordinal: 4, scheme: 'hmac' } });
  t1 = timeline(p.events());
  assert.equal(t1.current, 'ed25519');
  assert.equal(t1.ignored.length, 4);
  // After all that, an HMAC record is still a downgrade.
  approvePlan(p, p.hmac, 5);
  assert.deepEqual(ledgerOf(p).forgedPlans.map((f) => f.reason), ['scheme_downgrade']);
});

test('the scheme in force for a record is the last valid selection BEFORE it: a record cannot move itself ahead of its selection', async (t) => {
  const p = project(t);
  await createEd25519(p);
  const hm = approvePlan(p, p.hmac, 1);
  const sel = await select(p, 'ed25519');
  assert.ok(hm.seq < sel.seq);
  const tl = readSchemeTimeline(p.events(), () => true);
  assert.equal(tl.schemeAt(hm.seq), 'hmac');
  assert.equal(tl.schemeAt(sel.seq), 'hmac');
  assert.equal(tl.schemeAt(sel.seq + 1), 'ed25519');
});
