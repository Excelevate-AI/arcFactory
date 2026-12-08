import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { boundaryNeed, decideBoundary, gatherBoundary, BOUNDARY_REPAIR } from '../../src/boundary/enforce.ts';
import type { BoundaryEvidence } from '../../src/boundary/enforce.ts';
import { createApprovalKey, openApprovalVerifier } from '../../src/store/index.ts';
import type { Mode, RepositoryClass } from '../../src/domain/types.ts';
import { at, DAY, DIGEST, failed, inconclusive, OTHER_DIGEST, passing, receiptEnv, simulatedPassing, tamperLastReceipt } from './helpers.ts';
import type { ReceiptEnv } from './helpers.ts';

// The pure decision (WP5 rules 2 and 3): who needs a receipt, what evidence the log gives, and whether a maker may start.
// Receipts are real signed events; only the clock and the digest (a string the caller computes) are values here.

let e: ReceiptEnv;
afterEach(() => e?.done());

const gather = (over: Partial<Parameters<typeof gatherBoundary>[0]> = {}) => gatherBoundary({
  events: e.events(), projectId: 'proj-1', runnerDigest: DIGEST, now: at(DAY), verify: e.verifier, runnerInjected: false, ...over,
});
const notVerified = (ev: BoundaryEvidence) => { assert.equal(ev.verified, false); return ev as Extract<BoundaryEvidence, { verified: false }>; };

test('boundaryNeed: autonomous always needs a receipt, whatever the class (including fictional and undeclared)', () => {
  for (const c of [undefined, 'fictional', 'internal', 'client', 'public'] as const) {
    const n = boundaryNeed('autonomous', c);
    assert.equal(n.required, true, String(c));
    assert.match(n.because, /autonomous/);
  }
});

test('boundaryNeed: guided needs one for internal, client and public, and not for fictional or undeclared', () => {
  const need = (c: RepositoryClass | undefined) => boundaryNeed('guided', c);
  for (const c of ['internal', 'client', 'public'] as const) {
    assert.equal(need(c).required, true, c);
    assert.ok(need(c).because.includes(`"${c}"`), `names the class: ${need(c).because}`);
  }
  assert.equal(need('fictional').required, false);
  assert.equal(need(undefined).required, false);
  assert.match(need(undefined).because, /undeclared/);
});

test('gatherBoundary: no receipt at all is "none"', () => {
  e = receiptEnv();
  const v = notVerified(gather());
  assert.equal(v.reason, 'none');
  assert.match(v.detail, /no boundary receipt/);
});

test('gatherBoundary: a current passing receipt for the exact digest is verified, with an id, the seq and the period', () => {
  e = receiptEnv();
  const seq = e.append(passing());
  const v = gather();
  assert.ok(v.verified);
  assert.equal(v.seq, seq);
  assert.equal(v.runnerDigest, DIGEST);
  assert.match(v.receiptId, /^br-[0-9a-f]{10}$/);
  assert.equal(v.checkedAt, '2026-12-06T10:00:00.000Z');
  assert.equal(v.validUntil, '2026-12-13T10:00:00.000Z');
  assert.equal(v.simulated, false);
});

test('gatherBoundary: the receipt id is stable for the same receipt and differs between two measurements', () => {
  e = receiptEnv();
  e.append(passing());
  const first = gather();
  e.append(passing({ checkedAt: at(DAY) }));
  const second = gather({ now: at(DAY + 1000) });
  assert.ok(first.verified && second.verified);
  assert.notEqual(first.receiptId, second.receiptId);
  assert.equal((gather({ now: at(DAY + 1000) }) as { receiptId: string }).receiptId, second.receiptId);
});

test('gatherBoundary: each way a receipt can fail to count gives its own reason', () => {
  e = receiptEnv();
  e.append(passing());
  assert.equal(notVerified(gather({ now: at(8 * DAY) })).reason, 'expired');
  assert.equal(notVerified(gather({ runnerDigest: OTHER_DIGEST })).reason, 'digest_mismatch');
  assert.match(notVerified(gather({ runnerDigest: OTHER_DIGEST })).detail, /changed/);
  assert.equal(notVerified(gather({ projectId: 'someone-else' })).reason, 'none');
  e.done();
  e = receiptEnv();
  e.append(failed());
  assert.equal(notVerified(gather()).reason, 'failed');
  e.done();
  e = receiptEnv();
  e.append(inconclusive());
  assert.equal(notVerified(gather()).reason, 'inconclusive');
});

test('gatherBoundary: a newer failed receipt withdraws an older pass for the same digest', () => {
  e = receiptEnv();
  e.append(passing());
  assert.ok(gather().verified);
  e.append(failed({ checkedAt: at(DAY / 2) }));
  assert.equal(notVerified(gather()).reason, 'failed');
  e.append(passing({ checkedAt: at(DAY / 2 + 1000) }));
  assert.ok(gather().verified, 'a later pass for the same digest counts again');
});

test('gatherBoundary: a receipt edited after signing, or signed with another key, is "forged" and counts as absent', () => {
  e = receiptEnv();
  e.append(failed());
  tamperLastReceipt(e.logFile, (d) => { d['result'] = 'passing'; d['probes'] = (d['probes'] as Array<{ id: string; verdict: string }>).map((p) => ({ ...p, verdict: 'contained' })); });
  assert.equal(notVerified(gather()).reason, 'forged');
  e.done();

  e = receiptEnv();
  const other = receiptEnv();
  other.append(passing());
  // Another project's key signed it and the line was carried over: the MAC cannot verify under this project's key.
  const carried = other.events().find((x) => x.type === 'boundary.receipt')!;
  e.store.append({ type: 'boundary.receipt', runId: carried.runId, data: carried.data });
  assert.equal(notVerified(gather()).reason, 'forged');
  other.done();
});

test('gatherBoundary: a receipt read under a key that is not the one init recorded is forged (N10)', () => {
  // The verifier holds a key whose fingerprint the creation record in the log does not name: receipts it "verifies" are not believed.
  const dir = receiptEnv();
  const bare = `${dir.dir}/arcfactory/projects/proj-ffffffff`;
  assert.ok(createApprovalKey({ stateDir: bare }).ok);
  const v = openApprovalVerifier({ stateDir: bare });
  assert.ok(v.ok);
  dir.append(passing());
  const events = dir.events();
  const ev = gatherBoundary({ events, projectId: 'proj-1', runnerDigest: DIGEST, now: at(DAY), verify: v.value, runnerInjected: false });
  assert.equal(notVerified(ev).reason, 'forged');
  e = dir;
});

test('gatherBoundary: a simulated-double receipt satisfies the injected test seam but never a real configured runner', () => {
  e = receiptEnv();
  e.append(simulatedPassing());
  const real = notVerified(gather({ runnerInjected: false }));
  assert.equal(real.reason, 'simulated');
  assert.match(real.detail, /simulated test double/);
  const seam = gather({ runnerInjected: true });
  assert.ok(seam.verified);
  assert.equal(seam.simulated, true);
});

test('gatherBoundary: a real passing receipt satisfies the real runner; a newer simulated one then decides, so it cannot vouch for it', () => {
  e = receiptEnv();
  e.append(passing());
  assert.ok(gather({ runnerInjected: false }).verified);
  e.append(simulatedPassing({ checkedAt: at(1000) }));
  assert.equal(notVerified(gather({ runnerInjected: false, now: at(DAY) })).reason, 'simulated');
});

test('decideBoundary: not required and not verified is allowed (guided fictional/undeclared), and says so', () => {
  e = receiptEnv();
  for (const c of [undefined, 'fictional'] as const) {
    const d = decideBoundary({ mode: 'guided', repositoryClass: c, evidence: gather() });
    assert.equal(d.allowed, true);
    assert.equal(d.need.required, false);
    assert.equal(d.evidence.verified, false);
  }
});

test('decideBoundary: required and not verified refuses with the reason, the because, and the exact repair command', () => {
  e = receiptEnv();
  const d = decideBoundary({ mode: 'autonomous', repositoryClass: undefined, evidence: gather() });
  assert.equal(d.allowed, false);
  assert.ok(!d.allowed);
  assert.equal(d.evidence.reason, 'none');
  assert.match(d.error, /boundary not verified/);
  assert.match(d.error, /autonomous/);
  assert.match(d.error, /\(none\)/);
  assert.equal(BOUNDARY_REPAIR, 'arcfactory boundary-check --yes-risk');
  assert.ok(d.repair.includes('"arcfactory boundary-check --yes-risk"'));
});

test('decideBoundary: digest_mismatch tells the owner the runner config or executable changed since it was measured', () => {
  e = receiptEnv();
  e.append(passing());
  const d = decideBoundary({ mode: 'guided', repositoryClass: 'client', evidence: gather({ runnerDigest: OTHER_DIGEST }) });
  assert.ok(!d.allowed);
  assert.match(d.error, /\(digest_mismatch\)/);
  assert.match(d.error, /runner config or executable changed since it was measured/i);
  assert.match(d.repair, /changed since it was measured/);
  assert.ok(d.repair.includes('arcfactory boundary-check --yes-risk'));
});

test('decideBoundary: every reason is named in the error and every repair carries the command', () => {
  const reasons = ['none', 'expired', 'digest_mismatch', 'failed', 'inconclusive', 'forged', 'simulated', 'not_supplied'] as const;
  for (const reason of reasons) {
    const d = decideBoundary({ mode: 'autonomous', repositoryClass: 'client', evidence: { verified: false, reason, detail: `detail for ${reason}` } });
    assert.ok(!d.allowed, reason);
    assert.ok(d.error.includes(`(${reason})`), `${reason}: ${d.error}`);
    assert.ok(d.error.includes(`detail for ${reason}`), reason);
    assert.ok(d.repair.includes('arcfactory boundary-check --yes-risk'), reason);
  }
});

test('decideBoundary: evidence that is absent fails closed when required, like an absent planApprovals', () => {
  const modes: Array<[Mode, RepositoryClass | undefined, boolean]> = [
    ['autonomous', undefined, false], ['autonomous', 'fictional', false], ['guided', 'internal', false], ['guided', 'client', false], ['guided', 'public', false],
    ['guided', undefined, true], ['guided', 'fictional', true],
  ];
  for (const [mode, repositoryClass, allowed] of modes) {
    const d = decideBoundary({ mode, repositoryClass, evidence: undefined });
    assert.equal(d.allowed, allowed, `${mode} ${String(repositoryClass)}`);
    if (!d.allowed) assert.equal(d.evidence.reason, 'not_supplied');
  }
});

test('decideBoundary: verified evidence is allowed in every mode and class', () => {
  e = receiptEnv();
  e.append(passing());
  const ev = gather();
  for (const mode of ['guided', 'autonomous'] as const) for (const c of [undefined, 'fictional', 'internal', 'client', 'public'] as const) {
    assert.equal(decideBoundary({ mode, repositoryClass: c, evidence: ev }).allowed, true, `${mode} ${String(c)}`);
  }
});
