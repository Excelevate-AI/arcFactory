import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gatherJudgeSuite, describeJudgeSuite, listSuiteIds, loadSuite, suiteDir, verifySuiteIntegrity, writeSuite } from '../../src/judge/index.ts';
import { buildSuite } from '../../src/judge/index.ts';
import { judgeSuiteApprovalPayload, readApprovalLedger } from '../../src/policy/index.ts';
import type { JudgeSuiteApprovalRecord } from '../../src/policy/index.ts';
import type { RunEvent } from '../../src/domain/types.ts';
import { cleanupTemp, tempDir } from './helpers.ts';
import { suiteOf } from './fake-room.ts';

after(cleanupTemp);
const sign = (p: unknown): string => `mac:${JSON.stringify(p)}`;
const check = (_a: unknown, mac: unknown, signed?: unknown): boolean => signed !== undefined && mac === sign(signed);
let seq = 0;
const approvedEvent = (r: JudgeSuiteApprovalRecord, mac: unknown = sign(judgeSuiteApprovalPayload(r))): RunEvent =>
  ({ seq: ++seq, ts: 't', type: 'judge.suite.approved', runId: 'judge', data: { ...r, approvalMac: mac } });
const record = (suiteId: string, suiteDigest: string, over: Partial<JudgeSuiteApprovalRecord> = {}): JudgeSuiteApprovalRecord =>
  ({ projectId: 'p1', suiteId, suiteDigest, approver: 'Richard', approvalId: `a-${seq + 1}`, at: '2026-12-10T00:00:00.000Z', ...over });
const ledgerOf = (events: RunEvent[]) => readApprovalLedger(events, check);
const evidence = (stateDir: string, suiteId: string, events: RunEvent[]) => gatherJudgeSuite({ stateDir, projectId: 'p1', suiteId, ledger: ledgerOf(events) });

describe('suite model and store', () => {
  test('the digest is content-addressed: stable under test order, different for any changed byte, label or regression mark', () => {
    const a = suiteOf([{ id: 'a', requirement: 'FR-1' }, { id: 'b', requirement: 'FR-2' }]);
    const reordered = suiteOf([{ id: 'b', requirement: 'FR-2' }, { id: 'a', requirement: 'FR-1' }]);
    assert.equal(a.manifest.digest, reordered.manifest.digest);
    const body = suiteOf([{ id: 'a', requirement: 'FR-1', content: `${suiteOf([{ id: 'x', requirement: 'FR-1' }]).files.get('x.test.js')!.toString()}// changed\n` }, { id: 'b', requirement: 'FR-2' }]);
    const label = suiteOf([{ id: 'a', requirement: 'FR-3' }, { id: 'b', requirement: 'FR-2' }]);
    const regression = suiteOf([{ id: 'a', requirement: 'FR-1' }, { id: 'b', requirement: 'FR-2' }], true);
    const digests = new Set([a.manifest.digest, body.manifest.digest, label.manifest.digest, regression.manifest.digest]);
    assert.equal(digests.size, 4);
  });

  test('a suite needs an explicit regression decision and a valid id', () => {
    assert.equal(buildSuite({ suiteId: 's', regression: undefined as unknown as boolean, tests: [] }).ok, false);
    assert.equal(buildSuite({ suiteId: '../x', regression: false, tests: [] }).ok, false);
  });

  test('a suite is stored under the private state directory, round-trips, and is write-once unless replaced', () => {
    const state = tempDir('arcf-state-');
    const s = suiteOf([{ id: 'a', requirement: 'FR-1' }]);
    const w = writeSuite(state, s);
    assert.ok(w.ok);
    assert.equal(w.ok && w.value.dir, suiteDir(state, 's1'));
    const back = loadSuite(state, 's1');
    assert.ok(back.ok);
    assert.equal(back.ok && back.value.manifest.digest, s.manifest.digest);
    assert.deepEqual(listSuiteIds(state), ['s1']);
    assert.equal(writeSuite(state, s).ok, false, 'write-once');
    const other = suiteOf([{ id: 'a', requirement: 'FR-2' }]);
    assert.ok(writeSuite(state, other, { replace: true }).ok);
    const replaced = loadSuite(state, 's1');
    assert.equal(replaced.ok && replaced.value.manifest.digest, other.manifest.digest);
  });

  test('every tamper of a stored suite fails closed: edited test, edited manifest, extra file, missing file, link', () => {
    const base = (): { state: string; dir: string } => {
      const state = tempDir('arcf-state-');
      assert.ok(writeSuite(state, suiteOf([{ id: 'a', requirement: 'FR-1' }, { id: 'b', requirement: 'FR-2' }])).ok);
      return { state, dir: suiteDir(state, 's1') };
    };
    let t = base();
    appendFileSync(join(t.dir, 'files', 'a.test.js'), '// edited\n');
    assert.equal(loadSuite(t.state, 's1').ok, false, 'edited test');
    t = base();
    const m = JSON.parse(readFileSync(join(t.dir, 'suite.json'), 'utf8')) as { regression: boolean };
    m.regression = !m.regression;
    writeFileSync(join(t.dir, 'suite.json'), JSON.stringify(m));
    assert.equal(loadSuite(t.state, 's1').ok, false, 'edited manifest (regression mark)');
    t = base();
    writeFileSync(join(t.dir, 'files', 'extra.test.js'), 'x');
    assert.equal(loadSuite(t.state, 's1').ok, false, 'extra file');
    t = base();
    rmSync(join(t.dir, 'files', 'b.test.js'));
    assert.equal(loadSuite(t.state, 's1').ok, false, 'missing file');
    if (process.platform !== 'win32') {
      t = base();
      rmSync(join(t.dir, 'files', 'a.test.js'));
      const other = join(t.state, 'elsewhere.js');
      writeFileSync(other, readFileSync(join(suiteDir(t.state, 's1'), 'files', 'b.test.js')));
      symlinkSync(other, join(t.dir, 'files', 'a.test.js'));
      assert.equal(loadSuite(t.state, 's1').ok, false, 'a link in place of a test file');
      t = base();
      const real = join(t.state, 'real-files');
      mkdirSync(real);
      rmSync(join(t.dir, 'files'), { recursive: true });
      symlinkSync(real, join(t.dir, 'files'));
      assert.equal(loadSuite(t.state, 's1').ok, false, 'the files directory is a link');
    }
  });

  test('verifySuiteIntegrity rechecks an in-memory suite against its manifest', () => {
    const s = suiteOf([{ id: 'a', requirement: 'FR-1' }]);
    assert.ok(verifySuiteIntegrity(s).ok);
    s.files.set('a.test.js', Buffer.from('changed'));
    assert.equal(verifySuiteIntegrity(s).ok, false);
  });
});

describe('owner approval bound to the suite digest', () => {
  const setup = (): { state: string; digest: string } => {
    const state = tempDir('arcf-state-');
    const s = suiteOf([{ id: 'a', requirement: 'FR-1' }]);
    assert.ok(writeSuite(state, s).ok);
    return { state, digest: s.manifest.digest };
  };

  test('a stored suite with no approval is NOT approved', () => {
    const { state } = setup();
    assert.equal(evidence(state, 's1', []).state, 'not_approved');
  });

  test('a signed approval of exactly this digest approves it', () => {
    const { state, digest } = setup();
    const e = evidence(state, 's1', [approvedEvent(record('s1', digest))]);
    assert.equal(e.state, 'approved');
    assert.match(describeJudgeSuite(e), /APPROVED by Richard/);
  });

  test('a suite changed after approval is stale: the old approval no longer applies', () => {
    const { state, digest } = setup();
    const events = [approvedEvent(record('s1', digest))];
    assert.ok(writeSuite(state, suiteOf([{ id: 'a', requirement: 'FR-1', content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 9, 9), 18); };\n" }]), { replace: true }).ok);
    const e = evidence(state, 's1', events);
    assert.equal(e.state, 'stale');
    assert.match(describeJudgeSuite(e), /CHANGED since it was approved/);
  });

  test('an approval for another suite id or another project is not an approval of this one', () => {
    const { state, digest } = setup();
    assert.equal(evidence(state, 's1', [approvedEvent(record('other', digest))]).state, 'not_approved');
    assert.equal(evidence(state, 's1', [approvedEvent(record('s1', digest, { projectId: 'p2' }))]).state, 'not_approved');
  });

  test('an unsigned, mis-signed or digest-edited record approves nothing', () => {
    const { state, digest } = setup();
    const r = record('s1', digest);
    for (const events of [
      [approvedEvent(r, null)],
      [approvedEvent(r, 'mac:forged')],
      // signed for one digest, claims another: the MAC covers the digest, so editing the record voids it
      [approvedEvent({ ...r, suiteDigest: '0'.repeat(64) }, sign(judgeSuiteApprovalPayload(r)))],
    ]) {
      const e = evidence(state, 's1', events);
      assert.notEqual(e.state, 'approved');
    }
    assert.equal(evidence(state, 's1', [approvedEvent(r, 'mac:forged')]).state, 'forged');
  });

  test('without a signature check no judge approval is believed (fail closed), unlike library callers that trust other events', () => {
    const { state, digest } = setup();
    const ledger = readApprovalLedger([approvedEvent(record('s1', digest))]);
    assert.equal(ledger.judgeSuiteApprovals.length, 0);
    assert.equal(ledger.forgedJudgeSuites.length, 1);
    assert.equal(gatherJudgeSuite({ stateDir: state, projectId: 'p1', suiteId: 's1', ledger }).state, 'forged');
  });

  test('an unreadable or tampered suite is unusable, whatever is approved', () => {
    const { state, digest } = setup();
    appendFileSync(join(suiteDir(state, 's1'), 'files', 'a.test.js'), '// edited\n');
    assert.equal(evidence(state, 's1', [approvedEvent(record('s1', digest))]).state, 'unreadable');
    assert.equal(evidence(state, 'missing', []).state, 'unreadable');
  });
});
