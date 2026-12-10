// Fail closed when the selected Ed25519 key is gone: a log that holds a selection of ed25519 whose key id was recorded by `keys init`, but whose key files are no
// longer there, keeps the scheme at ed25519 ("key unavailable"). Signing refuses, HMAC records after the selection stay ignored, and nothing falls back to HMAC.
// A forged selection can only cause that refusal (denial of service); it can never lower the scheme. Real keys, real signers, a real log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';
import { PUBLIC_KEY_FILE, SEALED_KEY_FILE } from '../../src/seal/index.ts';
import { formatEd25519Mac, readSchemeTimeline } from '../../src/domain/signingScheme.ts';
import { openEd25519Keys, signingKeyDir } from '../../src/store/index.ts';
import { approvePlan, createEd25519, ledgerOf, project, select, T0 } from './helpers.ts';
import type { Project } from './helpers.ts';

const FAKE_SIG = `${'A'.repeat(86)}==`;
const timelineOf = (p: Project) => {
  const keys = openEd25519Keys({ stateDir: p.stateDir });
  return readSchemeTimeline(p.events(), (payload, mac) => keys.verify(payload, mac), { keyAvailable: (id) => keys.keyIds.includes(id) });
};
const dir = (p: Project): string => signingKeyDir({ stateDir: p.stateDir });
const fakeSelection = (p: Project, keyId: string, over: Record<string, unknown> = {}): void => {
  const have = p.events().filter((e) => e.type === 'signing.scheme.selected').length;
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { scheme: 'ed25519', ordinal: have + 1, keyId, at: T0, selectionMac: formatEd25519Mac(keyId, FAKE_SIG), ...over } });
};

for (const [name, files] of [['both key files', [PUBLIC_KEY_FILE, SEALED_KEY_FILE]], ['the public key file only', [PUBLIC_KEY_FILE]]] as const) {
  test(`key gone (${name}): the scheme stays ed25519 and a later HMAC approval is scheme_downgrade, not believed; earlier HMAC ones stay valid`, async (t) => {
    const p = project(t);
    approvePlan(p, p.hmac, 1);
    const { keyId } = await createEd25519(p);
    await select(p, 'ed25519');
    for (const f of files) rmSync(path.join(dir(p), f));
    const tl = timelineOf(p);
    assert.equal(tl.current, 'ed25519');
    assert.equal(tl.keyUnavailable, true);
    assert.equal(tl.selections[0]!.keyId, keyId);
    assert.equal(tl.ignored.length, 0, 'the selection is counted, not ignored');
    approvePlan(p, p.hmac, 2); // the fallback an attacker or a stale tool would want
    const ledger = ledgerOf(p);
    assert.deepEqual(ledger.planApprovals.map((r) => r.revision), [1], 'the approval made before the selection still verifies');
    assert.deepEqual(ledger.forgedPlans.map((f) => f.reason), ['scheme_downgrade']);
    assert.equal(ledger.signingScheme, 'ed25519');
    assert.equal(ledger.signingKeyUnavailable, true);
  });
}

test('key gone: restoring the key files restores verification and signing (the repair path)', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  const saved = path.join(p.root, 'saved-key');
  cpSync(dir(p), saved, { recursive: true });
  rmSync(dir(p), { recursive: true, force: true });
  assert.equal(timelineOf(p).keyUnavailable, true);
  cpSync(saved, dir(p), { recursive: true });
  const tl = timelineOf(p);
  assert.equal(tl.keyUnavailable, false);
  assert.equal(tl.current, 'ed25519');
  assert.equal(ledgerOf(p).signingKeyUnavailable, false);
});

test('key gone, then the owner had returned to hmac: the unverifiable hmac selection is ignored, so the project reads as blocked (documented false block)', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  await select(p, 'hmac');
  assert.equal(timelineOf(p).current, 'hmac');
  rmSync(dir(p), { recursive: true, force: true });
  const tl = timelineOf(p);
  assert.equal(tl.current, 'ed25519', 'an hmac selection that cannot be verified never counts: only a refusal is safe');
  assert.equal(tl.keyUnavailable, true);
  assert.equal(tl.ignored.length, 1);
});

// ---- forgery: a log-only writer can cause a refusal, never a downgrade ----------------------------------------------------------

test('forgery: a fake ed25519 selection naming a never-recorded key id is ignored, with the key present or gone (no refusal, no downgrade)', async (t) => {
  const p = project(t);
  const unknown = 'f'.repeat(64);
  fakeSelection(p, unknown);
  assert.equal(timelineOf(p).current, 'hmac');
  assert.equal(timelineOf(p).keyUnavailable, false);
  await createEd25519(p);
  rmSync(dir(p), { recursive: true, force: true });
  const tl = timelineOf(p);
  assert.equal(tl.keyUnavailable, false, 'an unrecorded key id cannot be used to block a project');
  assert.equal(tl.current, 'hmac');
  assert.equal(tl.ignored.length, 1);
  approvePlan(p, p.hmac, 1);
  assert.deepEqual(ledgerOf(p).planApprovals.map((r) => r.revision), [1]);
});

test('forgery: while the key is present, a fake selection naming it fails its signature and is ignored', async (t) => {
  const p = project(t);
  const { keyId } = await createEd25519(p);
  fakeSelection(p, keyId);
  const tl = timelineOf(p);
  assert.equal(tl.current, 'hmac');
  assert.equal(tl.keyUnavailable, false);
  assert.match(tl.ignored[0]!.reason, /does not verify/);
  await select(p, 'ed25519', 1); // an ignored fake takes no ordinal: the owner's real selection is still number 1 and still counts
  assert.equal(timelineOf(p).current, 'ed25519');
});

test('forgery: a fake selection naming a recorded key can only cause a refusal (denial of service), and only while that key is unavailable', async (t) => {
  const p = project(t);
  const { keyId } = await createEd25519(p);
  const saved = path.join(p.root, 'saved-key');
  cpSync(dir(p), saved, { recursive: true });
  rmSync(dir(p), { recursive: true, force: true });
  fakeSelection(p, keyId); // appended by someone who can write the log but holds no key
  const blocked = timelineOf(p);
  assert.equal(blocked.keyUnavailable, true, 'a refusal');
  assert.equal(blocked.current, 'ed25519');
  // It never enables HMAC: the fake selection cannot make an HMAC record believed, only block.
  approvePlan(p, p.hmac, 1);
  assert.deepEqual(ledgerOf(p).planApprovals, []);
  assert.deepEqual(ledgerOf(p).forgedPlans.map((f) => f.reason), ['scheme_downgrade']);
  // Restoring the key clears it again, because the fake never verifies.
  cpSync(saved, dir(p), { recursive: true });
  const ok = timelineOf(p);
  assert.equal(ok.keyUnavailable, false);
  assert.equal(ok.current, 'hmac');
  assert.equal(ok.ignored.length, 1);
});

test('forgery: no sequence of fake selections lowers the scheme: a fake hmac selection, a replayed one and an out-of-sequence one are all ignored, key present or gone', async (t) => {
  const p = project(t);
  const { keyId } = await createEd25519(p);
  const first = await select(p, 'ed25519');
  for (const over of [{ scheme: 'hmac', selectionMac: p.hmac.sign({ x: 1 }) }, { scheme: 'hmac', selectionMac: formatEd25519Mac(keyId, FAKE_SIG) }, { ordinal: 9 }, { ...first.data }]) fakeSelection(p, keyId, over);
  assert.equal(timelineOf(p).current, 'ed25519');
  rmSync(dir(p), { recursive: true, force: true });
  const tl = timelineOf(p);
  assert.equal(tl.current, 'ed25519');
  assert.equal(tl.keyUnavailable, true);
  assert.equal(tl.selections.length, 1, 'only the real selection counts; the fakes add no choice');
});

test('the library default: without the keyAvailable option nothing is counted as unavailable (the old behaviour of an unverifiable selection: ignored)', async (t) => {
  const p = project(t);
  await createEd25519(p);
  await select(p, 'ed25519');
  const tl = readSchemeTimeline(p.events(), () => false);
  assert.equal(tl.current, 'hmac');
  assert.equal(tl.keyUnavailable, false);
});
