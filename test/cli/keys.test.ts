import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runnerDigest } from '../../src/boundary/digest.ts';
import { currentPassingReceipt } from '../../src/boundary/receipt.ts';
import { loadPolicy } from '../../src/project/index.ts';
import { planApprovalPayload, readApprovalLedger, signatureCheckFor } from '../../src/policy/index.ts';
import { openApprovalSigner, openApprovalVerifier, openRunStore, signingKeyDir } from '../../src/store/index.ts';
import { SEALED_KEY_FILE } from '../../src/seal/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, roles } from '../controller/harness.ts';
import { scriptedMaker } from '../boundary/scripted-maker.ts';
import { events, reqProject, UNIT } from '../requirements/helpers.ts';
import { exportProject, makeHarness, mapObject, recipeJson, stateDirFor, withRun } from './helpers.ts';
import type { Harness } from './helpers.ts';
import { rmRetry } from '../rm-retry.ts';

// The Ed25519 key is real and sealed in `acl` mode (a real owner-only file). dpapi and keychain are never used here; their sealing is covered
// through injected runners in test/signing/init.test.ts and test/seal.

let h: Harness;
const temps: string[] = [];
afterEach(() => h?.cleanup());
after(() => { for (const d of temps) rmRetry(d); });

const acl = (x: Harness): void => { x.io.env['ARCFACTORY_KEY_MODE'] = 'acl'; };
const asTTY = (x: Harness, ...answers: string[]): void => { x.answers.push(...answers); (x.io as { isTTY: boolean }).isTTY = true; };
const macs = (x: Harness, type: string): string[] => events(x).filter((e) => e.type === type).map((e) => String(e.data['approvalMac'] ?? e.data['receiptMac']));

/** `arcfactory keys init` and `keys select ed25519`: the owner's two steps. */
async function optIn(x: Harness): Promise<void> {
  acl(x);
  const i = await x.run('keys', 'init');
  assert.equal(i.code, 0, i.err);
  const s = await x.run('keys', 'select', 'ed25519');
  assert.equal(s.code, 0, s.err);
}

function ledgerOf(x: Harness) {
  const v = openApprovalVerifier({ stateDir: stateDirFor(x) });
  assert.ok(v.ok);
  return readApprovalLedger(events(x), signatureCheckFor(v.value));
}

/** Everything that could carry the private key: the body of the unsealed PEM. */
function privateBody(x: Harness): string {
  const sealed = readFileSync(join(signingKeyDir({ stateDir: stateDirFor(x) }), SEALED_KEY_FILE), 'utf8');
  const pem = Buffer.from(JSON.parse(sealed).pem as string, 'base64').toString('utf8');
  return pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
}
function assertNoPrivate(x: Harness, ...texts: string[]): void {
  const body = privateBody(x);
  assert.ok(body.length > 20);
  for (const t of [...texts, readFileSync(join(stateDirFor(x), 'events.jsonl'), 'utf8')]) {
    assert.ok(!t.includes(body), 'the private key body appears in output or the log');
    assert.ok(!t.includes('PRIVATE KEY'), 'a private key armour line appears in output or the log');
  }
}

const planProject = (): Harness => {
  const x = makeHarness();
  x.write('.arcfactory/project.json', recipeJson());
  x.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({ size: 'product', trustBoundaries: ['not_applicable: synthetic'] }), null, 2)}\n`);
  return x;
};

// ---- the command ----------------------------------------------------------------------------------------------------------------

test('keys is listed, has its own usage, and rejects a missing or unknown subcommand and a bad flag (exit 3)', async () => {
  h = makeHarness();
  assert.match((await h.run('--help')).out, /^  keys init\|status\|select$/m);
  const help = await h.run('keys', '--help');
  assert.equal(help.code, 0);
  assert.ok(help.out.startsWith('usage: arcfactory keys init'));
  for (const args of [['keys'], ['keys', 'rotate'], ['keys', 'init', '--force'], ['keys', 'select'], ['keys', 'select', 'rsa'], ['keys', 'select', 'ed25519', 'hmac'], ['keys', 'status', '--yes']]) {
    assert.equal((await h.run(...args)).code, 3, args.join(' '));
  }
});

test('init refuses to guess a sealing mode on Linux: it names ARCFACTORY_KEY_MODE=acl and creates nothing', async () => {
  h = planProject();
  h.io.sealing = { platform: 'linux' };
  const r = await h.run('keys', 'init');
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: the Ed25519 key was not created: no default key mode on platform linux; set ARCFACTORY_KEY_MODE=acl explicitly/);
  assert.match(r.err, /\nstage: keys\nwork changed: no\n/);
  assert.equal(existsSync(signingKeyDir({ stateDir: stateDirFor(h) })), false);
  assert.equal(events(h).some((e) => e.type === 'signing.key.created'), false);
});

test('init creates the key once, prints the key id and the PUBLIC key only, and does not change which scheme new approvals use', async () => {
  h = planProject();
  acl(h);
  const r = await h.run('keys', 'init');
  assert.equal(r.code, 0, r.err);
  const rec = events(h).find((e) => e.type === 'signing.key.created')!;
  const keyId = String(rec.data['keyId']);
  assert.match(r.out, new RegExp(`key id:      ${keyId}`));
  assert.match(r.out, /sealed with: acl \(an owner-only file: it keeps other accounts out, not code running as your own user/);
  assert.match(r.out, /-----BEGIN PUBLIC KEY-----/);
  assert.match(r.out, /Migration: nothing is rewritten/);
  assertNoPrivate(h, r.out, r.err);
  const sealedBefore = readFileSync(join(signingKeyDir({ stateDir: stateDirFor(h) }), SEALED_KEY_FILE));
  const again = await h.run('keys', 'init');
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /Ed25519 signing key unchanged/);
  assert.deepEqual(readFileSync(join(signingKeyDir({ stateDir: stateDirFor(h) }), SEALED_KEY_FILE)), sealedBefore, 'never rotated');
  assert.equal(events(h).filter((e) => e.type === 'signing.key.created').length, 1);
  // Default off: an approval made now is HMAC.
  const plan = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(plan.code, 0, plan.err);
  assert.match(macs(h, 'plan.approved')[0]!, /^v2:[0-9a-f]{64}$/);
  assert.match(plan.out, /Approval key: [0-9a-f]{16}, created by arcfactory init/);
  assertNoPrivate(h, again.out, again.err, plan.out, plan.err);
});

test('status reports the default scheme and the key, never private material; --json is the same facts; --check unseals once and says so', async () => {
  h = planProject();
  acl(h);
  const none = await h.run('keys', 'status');
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /Scheme for new approvals: hmac \(the default until "arcfactory keys select ed25519"\)/);
  assert.match(none.out, /Ed25519 key: none/);
  assert.match(none.out, /HMAC approval key: recorded/);
  assert.match(none.out, /No Ed25519 key yet\. Run "arcfactory keys init"/);
  await h.run('keys', 'init');
  const s = await h.run('keys', 'status');
  assert.match(s.out, /Ed25519 key: recorded/);
  assert.match(s.out, /-----BEGIN PUBLIC KEY-----/);
  const json = JSON.parse((await h.run('keys', 'status', '--json')).out) as { scheme: string; ed25519: { state: string; keyId: string; mode: string; publicKeyPem: string }; hmac: { state: string }; selections: unknown[] };
  assert.equal(json.scheme, 'hmac');
  assert.equal(json.ed25519.state, 'recorded');
  assert.equal(json.ed25519.mode, 'acl');
  assert.match(json.ed25519.keyId, /^[0-9a-f]{64}$/);
  assert.match(json.ed25519.publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.equal(json.hmac.state, 'recorded');
  const checked = await h.run('keys', 'status', '--check');
  assert.equal(checked.code, 0, checked.err);
  assert.match(checked.out, /unseal check: ok: the private key unsealed and matches the recorded key id \(it was not printed\)/);
  assertNoPrivate(h, none.out, s.out, JSON.stringify(json), checked.out, checked.err);
  // A sealed file that no longer unseals: --check fails closed, with no key material in the message.
  writeFileSync(join(signingKeyDir({ stateDir: stateDirFor(h) }), SEALED_KEY_FILE), JSON.stringify({ v: 1, mode: 'acl', pem: 'AAAA' }));
  const broken = await h.run('keys', 'status', '--check');
  assert.equal(broken.code, 1);
  assert.match(broken.out, /unseal check: FAILED/);
});

test('select needs the key; selecting ed25519 is recorded and signed, and selecting it twice changes nothing', async () => {
  h = planProject();
  acl(h);
  const none = await h.run('keys', 'select', 'ed25519');
  assert.equal(none.code, 1);
  assert.match(none.err, /no Ed25519 signing key/);
  assert.match(none.err, /next: Run "arcfactory keys init" once/);
  assert.equal(events(h).some((e) => e.type === 'signing.scheme.selected'), false);
  await h.run('keys', 'init');
  const sel = await h.run('keys', 'select', 'ed25519');
  assert.equal(sel.code, 0, sel.err);
  assert.match(sel.out, /selected: new approvals are signed with Ed25519 key [0-9a-f]{16}\. A new HMAC approval is now refused\./);
  const ev = events(h).filter((e) => e.type === 'signing.scheme.selected');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0]!.data['scheme'], ev[0]!.data['ordinal']], ['ed25519', 1]);
  assert.match(String(ev[0]!.data['selectionMac']), /^ed25519:v1:[0-9a-f]{64}:/);
  assert.match((await h.run('keys', 'select', 'ed25519')).out, /unchanged: new approvals already use ed25519/);
  assert.equal(events(h).filter((e) => e.type === 'signing.scheme.selected').length, 1);
  const st = JSON.parse((await h.run('keys', 'status', '--json')).out) as { scheme: string };
  assert.equal(st.scheme, 'ed25519');
  assertNoPrivate(h, sel.out, sel.err);
});

// ---- every signing site, in Ed25519 mode ----------------------------------------------------------------------------------------

test('site: plan approve signs with Ed25519, shows the key id line, and the plan is approved for a launch', async () => {
  h = planProject();
  await optIn(h);
  const r = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Signing key: Ed25519 [0-9a-f]{16} \(sealed: acl\), created by arcfactory keys init at .*This approval is signed with it, not with HMAC\./);
  const [mac] = macs(h, 'plan.approved');
  assert.match(mac!, /^ed25519:v1:[0-9a-f]{64}:[A-Za-z0-9+/]{86}==$/);
  const ledger = ledgerOf(h);
  assert.deepEqual(ledger.planApprovals.map((p) => p.approver), ['richard']);
  assert.deepEqual(ledger.forgedPlans, []);
  assertNoPrivate(h, r.out, r.err);
});

test('site: requirements approve signs with Ed25519', async () => {
  h = reqProject();
  await optIn(h);
  asTTY(h, 'yes');
  const r = await h.run('requirements', 'approve', '--as', 'richard');
  assert.equal(r.code, 0, r.err);
  assert.match(macs(h, 'requirements.approved')[0]!, /^ed25519:v1:/);
  assert.deepEqual(ledgerOf(h).requirementsApprovals.map((a) => a.approver), ['richard']);
  const show = await h.run('requirements', 'show');
  assert.match(show.out, /APPROVED/);
});

test('site: judge approve signs with Ed25519', async () => {
  h = makeHarness();
  h.write('.arcfactory/project.json', recipeJson({ checks: [UNIT, { id: 'hidden', kind: 'judge', judge: { suiteId: 'hidden-1' }, timeoutMs: 60000, required: true }] }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  const dir = mkdtempSync(join(tmpdir(), 'arcf-keys-suite-'));
  temps.push(dir);
  const file = join(dir, 'suite.json');
  writeFileSync(file, JSON.stringify({ tests: [{ id: 't1', requirement: 'FR-1', filename: 'add.test.js', content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n" }] }));
  assert.equal((await h.run('judge', 'add', 'hidden-1', '--from', file, '--no-regression')).code, 0);
  await optIn(h);
  asTTY(h, 'yes');
  const r = await h.run('judge', 'approve', 'hidden-1', '--as', 'richard');
  assert.equal(r.code, 0, r.err);
  assert.match(macs(h, 'judge.suite.approved')[0]!, /^ed25519:v1:/);
  assert.deepEqual(ledgerOf(h).judgeSuiteApprovals.map((a) => a.suiteId), ['hidden-1']);
});

test('site: approve <waiting id> signs with Ed25519, and the approval settles the waiting item; one signed earlier with HMAC still counts', async () => {
  h = withRun();
  exportProject(h);
  assert.equal((await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous')).code, 0);
  // A first approval, made under HMAC (before the opt-in), must stay valid after it.
  const before = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes');
  assert.equal(before.code, 0, before.err);
  assert.match(macs(h, 'approval.granted')[0]!, /^v2:/);
  // A second waiting item, approved after the opt-in.
  const store = openRunStore(stateDirFor(h), h.clock);
  assert.ok(store.ok);
  store.value.append({ type: 'approval.waiting', runId: 't-run-1', sliceId: 'S1', data: { id: 'w-2', action: 'export_packet', target: join(h.repo.root, 'docs', 'arcfactory', 'packets-2'), scope: 'slice:S1' } });
  await optIn(h);
  const r = await h.run('approve', 'w-2', '--as', 'richard', '--yes');
  assert.equal(r.code, 0, r.err);
  const granted = macs(h, 'approval.granted');
  assert.match(granted[1]!, /^ed25519:v1:/);
  const ledger = ledgerOf(h);
  assert.equal(ledger.approvals.length, 2, 'the HMAC approval and the Ed25519 approval are both believed');
  assert.deepEqual(ledger.forged, []);
  const waiting = JSON.parse((await h.run('status', '--json')).out) as { waiting: unknown[] };
  assert.deepEqual(waiting.waiting, []);
});

test('site: packet export --as signs the approval it records with Ed25519', async () => {
  h = withRun();
  const dest = exportProject(h);
  assert.equal((await h.run('run', 'S1', '--yes-risk', '--mode', 'guided')).code, 0);
  await optIn(h);
  const r = await h.run('packet', 'export', dest, '--as', 'richard', '--yes');
  assert.equal(r.code, 0, r.err + r.out);
  const recorded = events(h).filter((e) => e.type === 'approval.granted' && e.data['approval'] !== undefined);
  assert.equal(recorded.length, 1, 'the signed record; the controller then adds a bare reference to it');
  assert.match(String(recorded[0]!.data['approvalMac']), /^ed25519:v1:/);
  assert.ok(existsSync(dest));
  assert.deepEqual(ledgerOf(h).forged, []);
});

test('site: boundary-check signs its receipt with Ed25519, and the receipt verifies from the project verifier', async () => {
  h = makeHarness({ runner: scriptedMaker() });
  h.write('.arcfactory/project.json', recipeJson({ runner: { command: process.execPath, args: ['-e', '0'], timeoutMs: 60000 } }));
  await optIn(h);
  const r = await h.run('boundary-check', '--yes-risk');
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(macs(h, 'boundary.receipt')[0]!, /^ed25519:v1:/);
  const policy = loadPolicy(h.repo.root);
  assert.ok(policy.ok);
  const v = openApprovalVerifier({ stateDir: stateDirFor(h) });
  assert.ok(v.ok);
  const current = currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: runnerDigest(policy.value.runner, h.io.platform, { cwd: h.repo.root, env: h.io.env }), now: h.clock.now(), verify: v.value });
  assert.ok(current.ok, JSON.stringify(current));
});

// ---- downgrade protection -------------------------------------------------------------------------------------------------------

test('downgrade: if the Ed25519 key cannot be used, signing REFUSES; it never falls back to HMAC, and nothing is recorded', async () => {
  h = planProject();
  await optIn(h);
  const mapBefore = readFileSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json'), 'utf8');
  const logBefore = readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8');
  rmSync(join(signingKeyDir({ stateDir: stateDirFor(h) }), SEALED_KEY_FILE));
  const r = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: this project signs new approvals with Ed25519 and that key cannot be used: /);
  assert.match(r.err, /next: arcFactory will not fall back to HMAC\./);
  assert.equal(readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8'), logBefore, 'nothing was recorded');
  assert.equal(readFileSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json'), 'utf8'), mapBefore, 'the map was not touched');
  // The same for approve, packet export and a receipt: every site goes through the one signer.
  const bc = await h.run('boundary-check', '--yes-risk');
  assert.equal(bc.code, 1);
  assert.match(bc.err, /will not fall back to HMAC/);
});

test('fail closed: after Ed25519 is selected and the key files are removed, signing refuses, status says BLOCKED with the repair, init is refused, and restoring the key unblocks', async () => {
  h = planProject();
  await optIn(h);
  const dir = signingKeyDir({ stateDir: stateDirFor(h) });
  const saved = mkdtempSync(join(tmpdir(), 'af-keysaved-'));
  temps.push(saved);
  cpSync(dir, join(saved, 'key'), { recursive: true });
  rmSync(dir, { recursive: true, force: true });
  const logBefore = readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8');
  // signing: no HMAC fallback, nothing recorded
  const r = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.err, /selected Ed25519 and its key [0-9a-f]{16} is no longer available here/);
  assert.match(r.err, /will not fall back to HMAC/);
  assert.match(r.err, /Restore the Ed25519 key directory/);
  assert.match(r.err, /arcfactory clean/);
  assert.equal(readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8'), logBefore, 'nothing was recorded');
  // status: text and JSON
  const st = await h.run('keys', 'status');
  assert.equal(st.code, 0, st.err);
  assert.match(st.out, /Scheme for new approvals: ed25519, key unavailable: BLOCKED/);
  assert.match(st.out, /Repair: Restore the Ed25519 key directory/);
  assert.match(st.out, /arcfactory clean/);
  const json = JSON.parse((await h.run('keys', 'status', '--json')).out) as { scheme: string; blocked: boolean; repair: string };
  assert.equal(json.scheme, 'ed25519');
  assert.equal(json.blocked, true);
  assert.match(json.repair, /Restore the Ed25519 key directory/);
  // init: a new key has a different id and cannot verify the old selection, so it is refused and creates nothing
  const init = await h.run('keys', 'init');
  assert.equal(init.code, 1);
  assert.match(init.err, /no longer available/);
  assert.match(init.err, /Restore the Ed25519 key directory/);
  assert.equal(existsSync(dir), false, 'no key was created');
  // select hmac cannot help either: it needs the Ed25519 key
  const back = await h.run('keys', 'select', 'hmac');
  assert.equal(back.code, 1);
  assert.equal(readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8'), logBefore);
  // repair: restore the directory
  cpSync(join(saved, 'key'), dir, { recursive: true });
  const ok = JSON.parse((await h.run('keys', 'status', '--json')).out) as { blocked: boolean };
  assert.equal(ok.blocked, false);
  const approved = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(approved.code, 0, approved.err);
  assert.ok(macs(h, 'plan.approved').every((m) => m.startsWith('ed25519:v1:')));
});

test('fail closed: the other repair, "arcfactory clean", leaves a project that starts over with HMAC', async () => {
  h = planProject();
  await optIn(h);
  rmSync(signingKeyDir({ stateDir: stateDirFor(h) }), { recursive: true, force: true });
  assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 1);
  const clean = await h.run('clean', '--yes');
  assert.equal(clean.code, 0, clean.err);
  const reinit = await h.run('init');
  assert.equal(reinit.code, 0, reinit.err);
  assert.equal(JSON.parse((await h.run('keys', 'status', '--json')).out).blocked, false);
  const again = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(again.code, 0, again.err);
  assert.ok(macs(h, 'plan.approved').every((m) => m.startsWith('v2:')), 'a fresh project is an HMAC project until it opts in again');
});

test('downgrade: an HMAC record appended after the opt-in is not believed, and status says why; earlier ones stay valid', async () => {
  h = planProject();
  acl(h);
  await h.run('keys', 'init');
  assert.equal((await h.run('plan', 'approve', '--as', 'richard', '--yes')).code, 0); // HMAC, before the opt-in
  await h.run('keys', 'select', 'ed25519');
  // An attacker (or a stale tool) holding only the HMAC key writes a plan approval after the opt-in.
  const signer = openApprovalSigner({ stateDir: stateDirFor(h) });
  assert.ok(signer.ok);
  const st = openRunStore(stateDirFor(h), h.clock);
  assert.ok(st.ok);
  const rec = { projectId: 'proj-cli', revision: 2, approver: 'richard', approvalId: 'late-hmac', at: '2026-12-06T10:00:00.000Z', mapDigest: 'a'.repeat(64) };
  st.value.append({ type: 'plan.approved', runId: 'plan-r2', data: { ...rec, approvalMac: signer.value.sign(planApprovalPayload(rec)) } });
  const ledger = ledgerOf(h);
  assert.deepEqual(ledger.planApprovals.map((p) => p.revision), [1], 'the pre-opt-in HMAC approval still verifies');
  assert.deepEqual(ledger.forgedPlans.map((f) => f.reason), ['scheme_downgrade']);
  const status = JSON.parse((await h.run('status', '--json')).out) as { warnings: string[] };
  assert.ok(status.warnings.some((w) => /plan\.approved ignored: scheme_downgrade \(signed with HMAC after this project selected Ed25519/.test(w)), status.warnings.join(' | '));
});

test('downgrade: returning to hmac needs a terminal and a typed "yes" (no flag), and is signed with the Ed25519 key; HMAC signing then resumes', async () => {
  h = planProject();
  await optIn(h);
  const noTty = await h.run('keys', 'select', 'hmac');
  assert.equal(noTty.code, 1);
  assert.match(noTty.err, /^error: selecting hmac was not confirmed; nothing was recorded/);
  assert.match(noTty.err, /can only be done on a terminal/);
  assert.equal((await h.run('keys', 'select', 'hmac', '--yes')).code, 3, 'there is no --yes');
  asTTY(h, 'no');
  assert.equal((await h.run('keys', 'select', 'hmac')).code, 1, 'anything but yes declines');
  assert.equal(events(h).filter((e) => e.type === 'signing.scheme.selected').length, 1, 'still only the opt-in');
  h.answers.push('yes');
  const back = await h.run('keys', 'select', 'hmac');
  assert.equal(back.code, 0, back.err);
  assert.match(back.out, /new approvals use HMAC again/);
  const sels = events(h).filter((e) => e.type === 'signing.scheme.selected');
  assert.deepEqual(sels.map((e) => [e.data['scheme'], e.data['ordinal']]), [['ed25519', 1], ['hmac', 2]]);
  assert.match(String(sels[1]!.data['selectionMac']), /^ed25519:v1:/, 'leaving Ed25519 is signed by it');
  (h.io as { isTTY: boolean }).isTTY = false;
  const plan = await h.run('plan', 'approve', '--as', 'richard', '--yes');
  assert.equal(plan.code, 0, plan.err);
  assert.match(macs(h, 'plan.approved')[0]!, /^v2:/, 'HMAC again, by the owner\'s explicit choice');
  assert.deepEqual(ledgerOf(h).planApprovals.map((p) => p.revision), [1]);
});

test('downgrade: a project that never opted in is unaffected, and with no Ed25519 key HMAC works exactly as before', async () => {
  h = reqProject();
  asTTY(h, 'yes');
  const r = await h.run('requirements', 'approve', '--as', 'richard');
  assert.equal(r.code, 0, r.err);
  assert.match(macs(h, 'requirements.approved')[0]!, /^v2:/);
  assert.equal(existsSync(signingKeyDir({ stateDir: stateDirFor(h) })), false, 'no Ed25519 file was created by anything but keys init');
  assert.equal(ledgerOf(h).signingScheme, 'hmac');
});

test('keys commands never print private material, even when they fail', async () => {
  h = planProject();
  acl(h);
  const out: string[] = [];
  const go = async (...a: string[]) => { const r = await h.run(...a); out.push(r.out, r.err); return r; };
  await go('keys', 'init');
  await go('keys', 'status', '--json');
  await go('keys', 'select', 'ed25519');
  await go('keys', 'status', '--check');
  writeFileSync(join(signingKeyDir({ stateDir: stateDirFor(h) }), SEALED_KEY_FILE), readFileSync(join(signingKeyDir({ stateDir: stateDirFor(h) }), SEALED_KEY_FILE), 'utf8').replace('"pem":"', '"pem":"AAAA'));
  await go('keys', 'status', '--check');
  await go('plan', 'approve', '--as', 'richard', '--yes');
  const files = readdirSync(signingKeyDir({ stateDir: stateDirFor(h) }));
  assert.ok(files.includes(SEALED_KEY_FILE));
  const all = out.join('\n');
  assert.ok(!/PRIVATE KEY/.test(all));
  assert.ok(!all.includes('"pem"'));
});

test('clean removes the Ed25519 key directory along with the HMAC key, and lists it first', async () => {
  h = planProject();
  await optIn(h);
  const dir = signingKeyDir({ stateDir: stateDirFor(h) });
  assert.ok(existsSync(dir));
  asTTY(h, 'yes');
  const r = await h.run('clean');
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes(`Ed25519 signing key: ${dir}`), r.out);
  assert.equal(existsSync(dir), false);
});

test('a roles-driven run is untouched by an unused Ed25519 key: HMAC approvals still gate the run', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  h = makeHarness({ runner: r.runner });
  exportProject(h);
  acl(h);
  assert.equal((await h.run('keys', 'init')).code, 0);
  const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /waiting t-decision-1/);
  assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
  assert.match(macs(h, 'approval.granted')[0]!, /^v2:/);
});
