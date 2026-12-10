import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import type { JudgeProvider, JudgeResult } from '../../src/judge/index.ts';
import { JUDGE_REASON_CODES, gatherJudgeSuite, writeSuite } from '../../src/judge/index.ts';
import type { JudgeSuiteEvidence } from '../../src/judge/index.ts';
import { judgeSuiteApprovalPayload, readApprovalLedger } from '../../src/policy/index.ts';
import type { CheckDefinition, CheckReceipt, RunEvent } from '../../src/domain/types.ts';
import { evaluateReadiness, judgeReceiptBound } from '../../src/readiness/index.ts';
import { baseMap, baseSlice, basePolicy, briefOf, checkerPasses, GOOD_FILES, makerWrites, makeProject, nodeCheck, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import type { Project } from '../controller/harness.ts';
import { cleanupTemp } from './helpers.ts';
import { suiteOf } from './fake-room.ts';

after(cleanupTemp);

const IMAGE = `sha256:${'1'.repeat(64)}`;
const CANARY = 'ARCF-HIDDEN-CANARY-c0ffee';
const HIDDEN: CheckDefinition = { id: 'hidden', kind: 'judge', command: 'arcfactory:judge', args: [], timeoutMs: 5000, required: true, judge: { suiteId: 's1' } };
const policy = (over: Partial<Parameters<typeof basePolicy>[0]> = {}) => basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), HIDDEN], maxAttempts: 1, ...over });
const map = () => baseMap({
  acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: ['unit', 'hidden'] }],
  slices: [baseSlice({ checkIds: ['unit', 'hidden'] })],
});

const sign = (p: unknown): string => `mac:${JSON.stringify(p)}`;
const check = (_a: unknown, mac: unknown, signed?: unknown): boolean => signed !== undefined && mac === sign(signed);
function approvalEvents(suiteDigest: string, suiteId = 's1'): RunEvent[] {
  const r = { projectId: 'proj-ctl', suiteId, suiteDigest, approver: 'richard', approvalId: 'ja-1', at: '2026-12-06T09:00:00.000Z' };
  return [{ seq: 1, ts: 't', type: 'judge.suite.approved', runId: 'judge', data: { ...r, approvalMac: sign(judgeSuiteApprovalPayload(r)) } }];
}

/** Stores the suite in the private state dir and returns the evidence the CLI would hand the controller. */
function withSuite(p: Project, o: { approve?: boolean; regression?: boolean } = {}): { evidence: JudgeSuiteEvidence; digest: string } {
  const suite = suiteOf([{ id: `t-${CANARY}`, requirement: 'FR-1', content: `// ${CANARY}\n${"module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n"}` }, { id: 'u2', requirement: 'FR-2' }], o.regression ?? false);
  assert.ok(writeSuite(p.stateDir, suite).ok);
  const digest = suite.manifest.digest;
  const ledger = readApprovalLedger(o.approve === false ? [] : approvalEvents(digest), check);
  return { evidence: gatherJudgeSuite({ stateDir: p.stateDir, projectId: 'proj-ctl', suiteId: 's1', ledger }), digest };
}

interface FakeOpts { verdict?: JudgeResult['verdict']; reasonCode?: JudgeResult['reasonCode']; over?: (r: JudgeResult) => Partial<JudgeResult>; throws?: boolean; hang?: boolean; imageFails?: boolean }
function fakeJudge(o: FakeOpts = {}): JudgeProvider & { calls: Array<{ head: string; suiteDigest: string; approved: string; repoRoot: string }> } {
  const calls: Array<{ head: string; suiteDigest: string; approved: string; repoRoot: string }> = [];
  return {
    name: 'fake-judge', calls,
    async imageId() { if (o.imageFails) throw new Error('no image'); return IMAGE; },
    async judge(head, suite, opts) {
      calls.push({ head, suiteDigest: suite.manifest.digest, approved: opts.approvedSuiteDigest, repoRoot: opts.repoRoot });
      if (o.throws) throw new Error(`boom ${CANARY}`);
      if (o.hang) {
        // The controller's own deadline timer is unref'd, so something here must keep the loop alive until it fires.
        const keep = setTimeout(() => undefined, 30_000);
        await new Promise((_r, rej) => opts.signal?.addEventListener('abort', () => { clearTimeout(keep); rej(new Error('aborted')); }));
      }
      const verdict = o.verdict ?? 'pass';
      const base: JudgeResult = {
        verdict, reasonCode: verdict === 'could_not_check' ? (o.reasonCode ?? 'room_error') : null, reason: `${CANARY} says no`, candidateHead: head, suiteDigest: suite.manifest.digest, imageId: IMAGE,
        requirements: ['FR-1', 'FR-2'], unmet: verdict === 'fail' ? [{ requirementId: 'FR-1', failureCategory: 'assertion_failed' }] : [], durationMs: 12,
      };
      return { ...base, ...(o.over ? o.over(base) : {}) };
    },
  };
}

function project(maker: Parameters<typeof roles>[0]['maker'] = makerWrites(GOOD_FILES), over: { maxAttempts?: number } = {}): { p: Project; r: ReturnType<typeof roles> } {
  const r = roles({ maker, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: policy(over), map: map() });
  return { p, r };
}

describe('the judge as a check kind, through the controller', () => {
  test('an approved suite and a passing verdict is a bound pass receipt and a ready label', async () => {
    const { p } = project();
    try {
      const { evidence, digest } = withSuite(p);
      const judge = fakeJudge();
      const out = await runSlice(p.deps({ judge, judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'pass');
      assert.equal(rc.cause, undefined);
      assert.equal(rc.candidateHead, out.candidate?.head);
      assert.equal(rc.judge?.suiteDigest, digest);
      assert.equal(rc.judge?.imageId, IMAGE);
      assert.equal(rc.judge?.verdict, 'pass');
      assert.deepEqual(rc.judge?.requirements, ['FR-1', 'FR-2']);
      assert.equal(out.readiness.state, 'ready_for_owner_review', out.readiness.reasons.join('; '));
      assert.equal(out.label, 'ready_for_owner_review');
      // The provider was asked about exactly the candidate head, with exactly the approved digest, in the real repository.
      assert.deepEqual(judge.calls.map((c) => [c.head, c.suiteDigest, c.approved, c.repoRoot]), [[out.candidate!.head, digest, digest, p.repo.root]]);
      // The receipt is in the log, like any other.
      const logged = p.store.readRun('run-1');
      assert.ok(logged.ok && logged.value.some((e) => e.type === 'check.receipt' && (e.data as { checkId?: string }).checkId === 'hidden'));
    } finally { p.cleanup(); }
  });

  test('a failing verdict is a fail receipt, not ready, and its text carries requirement ids only (never a test id, file or canary)', async () => {
    const { p } = project();
    try {
      const { evidence } = withSuite(p);
      const out = await runSlice(p.deps({ judge: fakeJudge({ verdict: 'fail' }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'fail');
      assert.equal(rc.cause, 'judge_fail');
      assert.notEqual(out.readiness.state, 'ready_for_owner_review');
      assert.match(rc.outputExcerpt, /FR-1 \(assertion_failed\)/);
      const everything = JSON.stringify({ rc, findings: out.findings, reasons: out.reasons });
      assert.ok(!everything.includes(CANARY), 'nothing from a test or provider text reaches a receipt or finding');
      assert.ok(!everything.includes('t-ARCF'), 'no test id');
    } finally { p.cleanup(); }
  });

  test('the repair brief a maker gets after a judge failure holds requirement ids and categories, and nothing of the suite', async () => {
    const { p, r } = project([makerWrites({ 'src/feature/done.txt': 'nope\n' }), makerWrites(GOOD_FILES)], { maxAttempts: 2 });
    try {
      const { evidence } = withSuite(p);
      await runSlice(p.deps({ judge: fakeJudge({ verdict: 'fail' }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      assert.ok(r.calls.maker.length >= 2, 'a repair attempt was made');
      const brief = JSON.stringify(briefOf(r.calls.maker[1]!));
      assert.match(brief, /FR-1/);
      assert.ok(!brief.includes(CANARY));
      assert.ok(!brief.includes('t-ARCF'));
      assert.ok(!brief.includes('arcfactory:judge') || brief.includes('hidden judge check'), 'no fake command to run');
    } finally { p.cleanup(); }
  });

  for (const code of JUDGE_REASON_CODES.filter((c) => c !== 'suite_not_approved' && c !== 'suite_changed')) {
    test(`could_not_check (${code}) is a blocked receipt and never ready: could_not_check is never a pass`, async () => {
      const { p } = project();
      try {
        const { evidence } = withSuite(p);
        const out = await runSlice(p.deps({ judge: fakeJudge({ verdict: 'could_not_check', reasonCode: code }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
        const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
        assert.equal(rc.state, 'blocked');
        assert.equal(rc.judge?.verdict, 'could_not_check');
        assert.equal(rc.judge?.reasonCode, code);
        assert.notEqual(rc.state, 'pass');
        assert.notEqual(out.readiness.state, 'ready_for_owner_review');
        assert.notEqual(out.label, 'ready_for_owner_review');
        assert.ok(!JSON.stringify(rc).includes(CANARY), 'the provider\'s own reason text is not copied');
      } finally { p.cleanup(); }
    });
  }

  test('a suite with no approval is never run: the receipt is blocked judge_suite_not_approved and the provider is not called', async () => {
    for (const mode of ['absent evidence', 'not approved', 'stale']) {
      const { p } = project();
      try {
        const { evidence, digest } = withSuite(p, { approve: mode === 'stale' ? true : false });
        let judgeSuites: Record<string, JudgeSuiteEvidence> | undefined = { s1: evidence };
        if (mode === 'absent evidence') judgeSuites = undefined;
        if (mode === 'stale') judgeSuites = { s1: { state: 'stale', suiteId: 's1', digest: 'e'.repeat(64), approvedDigest: digest, approvalId: 'x', regression: false, requirements: ['FR-1'] } };
        const judge = fakeJudge();
        const out = await runSlice(p.deps({ judge, ...(judgeSuites ? { judgeSuites } : {}) }), { sliceId: 'S1', runId: 'run-1' });
        const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
        assert.equal(rc.state, 'blocked', mode);
        assert.equal(rc.cause, 'judge_suite_not_approved', mode);
        assert.equal(judge.calls.length, 0, `${mode}: the provider must not be asked`);
        assert.notEqual(out.readiness.state, 'ready_for_owner_review', mode);
      } finally { p.cleanup(); }
    }
  });

  test('a suite changed after approval is refused even though the evidence says approved: the controller reloads it and compares digests', async () => {
    const { p } = project();
    try {
      const { evidence } = withSuite(p);
      // Replace the stored suite AFTER the CLI gathered "approved" evidence for the old content.
      assert.ok(writeSuite(p.stateDir, suiteOf([{ id: 'x', requirement: 'FR-1', content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 1, 1), 2); };\n" }]), { replace: true }).ok);
      const judge = fakeJudge();
      const out = await runSlice(p.deps({ judge, judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'blocked');
      assert.equal(rc.cause, 'judge_suite_not_approved');
      assert.equal(rc.judge?.reasonCode, 'suite_changed');
      assert.equal(judge.calls.length, 0);
    } finally { p.cleanup(); }
  });

  test('no judge provider is could_not_check (provider_unavailable), never a pass', async () => {
    const { p } = project();
    try {
      const { evidence } = withSuite(p);
      const out = await runSlice(p.deps({ judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'blocked');
      assert.equal(rc.judge?.reasonCode, 'provider_unavailable');
      assert.notEqual(out.readiness.state, 'ready_for_owner_review');
    } finally { p.cleanup(); }
  });

  const lies: Array<[string, (r: JudgeResult) => Partial<JudgeResult>]> = [
    ['a verdict for another head', () => ({ candidateHead: 'f'.repeat(40) })],
    ['a verdict for another suite digest', () => ({ suiteDigest: 'd'.repeat(64) })],
    ['a verdict from another image', () => ({ imageId: `sha256:${'2'.repeat(64)}` })],
    ['a verdict for other requirements', () => ({ requirements: ['FR-1'] })],
    ['an unknown verdict word', () => ({ verdict: 'approved' as never })],
    ['could_not_check with a reason code outside the vocabulary', () => ({ verdict: 'could_not_check', reasonCode: 'because I said so' as never })],
    ['a pass that carries a could-not-check reason', () => ({ reasonCode: 'room_error' })],
  ];
  for (const [name, over] of lies) {
    test(`an untrusted provider answer is checked: ${name} is could_not_check (provider_malformed), never a pass`, async () => {
      const { p } = project();
      try {
        const { evidence } = withSuite(p);
        const out = await runSlice(p.deps({ judge: fakeJudge({ over }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
        const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
        assert.equal(rc.state, 'blocked');
        assert.equal(rc.judge?.reasonCode, 'provider_malformed');
        assert.notEqual(out.readiness.state, 'ready_for_owner_review');
      } finally { p.cleanup(); }
    });
  }

  test('a provider that throws is could_not_check, and its message (a canary here) never reaches the receipt', async () => {
    const { p } = project();
    try {
      const { evidence } = withSuite(p);
      const out = await runSlice(p.deps({ judge: fakeJudge({ throws: true }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'blocked');
      assert.ok(!JSON.stringify(rc).includes(CANARY));
      assert.notEqual(out.readiness.state, 'ready_for_owner_review');
    } finally { p.cleanup(); }
  });

  test('a provider that never answers is cut off at the check deadline and is could_not_check', async () => {
    const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const quick = { ...HIDDEN, timeoutMs: 80 };
    const p = makeProject({ runner: r.runner, policy: basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), quick], maxAttempts: 1 }), map: map() });
    try {
      const { evidence } = withSuite(p);
      const out = await runSlice(p.deps({ judge: fakeJudge({ hang: true }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'blocked');
      assert.notEqual(out.readiness.state, 'ready_for_owner_review');
    } finally { p.cleanup(); }
  });

  test('a judge image id that cannot be learned is could_not_check (image_unavailable)', async () => {
    const { p } = project();
    try {
      const { evidence } = withSuite(p);
      const out = await runSlice(p.deps({ judge: fakeJudge({ imageFails: true }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      const rc = out.receipts.find((x) => x.checkId === 'hidden')!;
      assert.equal(rc.state, 'blocked');
      assert.equal(rc.judge?.reasonCode, 'image_unavailable');
    } finally { p.cleanup(); }
  });

  test('the packet lists judged requirement ids on a pass, and a Not checked section where the judge could not check; it holds no test content', async () => {
    for (const verdict of ['pass', 'could_not_check'] as const) {
      const { p } = project();
      try {
        const { evidence } = withSuite(p);
        const out = await runSlice(p.deps({ judge: fakeJudge({ verdict, reasonCode: 'does_not_discriminate' }), judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
        assert.ok(out.packet, 'a packet was staged');
        const { readFileSync } = await import('node:fs');
        const { join } = await import('node:path');
        const md = readFileSync(join(out.packet!.dir, 'proof-packet.md'), 'utf8');
        const json = JSON.parse(readFileSync(join(out.packet!.dir, 'proof-packet.json'), 'utf8')) as { schema: string; judge?: { judgedRequirements: string[]; notChecked: string[]; checks: Array<{ state: string }> } };
        assert.equal(json.schema, 'arcfactory.proof-packet/1');
        assert.ok(json.judge, 'the judge block is present');
        assert.ok(!md.includes(CANARY) && !JSON.stringify(json).includes(CANARY) && !md.includes('t-ARCF'));
        assert.match(md, /## Judge \(hidden tests\)/);
        assert.match(md, /### Not checked/);
        if (verdict === 'pass') {
          assert.deepEqual(json.judge!.judgedRequirements, ['FR-1', 'FR-2']);
          assert.deepEqual(json.judge!.notChecked, []);
          assert.match(md, /judged by approved hidden tests: FR-1, FR-2/);
        } else {
          assert.deepEqual(json.judge!.judgedRequirements, []);
          assert.equal(json.judge!.checks[0]!.state, 'could_not_check');
          assert.match(json.judge!.notChecked[0]!, /could not check \(does_not_discriminate\)/);
        }
      } finally { p.cleanup(); }
    }
  });
});

describe('readiness binds a judge pass to the approved suite digest and the judge image', () => {
  const head = 'a'.repeat(40);
  const rcpt = (over: Partial<CheckReceipt> = {}): CheckReceipt => ({
    id: 'r1', checkId: 'hidden', definitionDigest: '', candidateHead: head, materializedHead: head, state: 'pass', exitCode: null, durationMs: 1,
    environment: { platform: 'judge:fake', node: 'n/a', cwd: '' }, startedAt: '2026-12-06T10:00:00.000Z', outputDigest: 'x', outputExcerpt: 'judge: pass',
    judge: { suiteId: 's1', suiteDigest: 'd'.repeat(64), imageId: IMAGE, verdict: 'pass', reasonCode: null, requirements: ['FR-1'], unmet: [] }, ...over,
  });
  const ready = async (receipts: CheckReceipt[], bindings?: Record<string, { suiteDigest: string; imageId: string }>) => {
    const { digestOf } = await import('../../src/domain/digest.ts');
    const pol = basePolicy({ checks: [HIDDEN] });
    const m = baseMap({ acceptance: [{ id: 'AC-1', text: 't', checkIds: ['hidden'] }], slices: [baseSlice({ checkIds: ['hidden'] })] });
    const digest = digestOf(HIDDEN);
    return evaluateReadiness({
      slice: m.slices[0]!, map: m, policy: pol, candidate: { sliceId: 'S1', attempt: 1, base: 'b'.repeat(40), head, changedPaths: [], capturedAt: '2026-12-06T10:00:00.000Z' }, currentHead: head,
      receipts: receipts.map((r) => ({ ...r, definitionDigest: digest })), checkerResult: { candidateHead: head, contextId: 'c', verdict: 'pass', findings: [] } as never,
      makerContextIds: [], guardFlagged: false, guardReviewed: true, scopeViolations: [], openGates: [], now: '2026-12-06T10:05:00.000Z', ...(bindings ? { judgeBindings: bindings } : {}),
    }).checkStates['hidden'];
  };
  const GOOD = { hidden: { suiteDigest: 'd'.repeat(64), imageId: IMAGE } };

  test('a pass bound to exactly the approved digest and image counts', async () => { assert.equal(await ready([rcpt()], GOOD), 'pass'); });
  test('a pass for another (older or edited) suite digest is ignored: stale', async () => {
    assert.equal(await ready([rcpt({ judge: { ...rcpt().judge!, suiteDigest: 'e'.repeat(64) } })], GOOD), 'stale');
  });
  test('a pass from another judge image is ignored: stale', async () => {
    assert.equal(await ready([rcpt({ judge: { ...rcpt().judge!, imageId: `sha256:${'3'.repeat(64)}` } })], GOOD), 'stale');
  });
  test('a pass with no binding block (an unbound receipt) is ignored', async () => {
    const { judge: _drop, ...unbound } = rcpt();
    assert.equal(await ready([unbound as CheckReceipt], GOOD), 'stale');
  });
  test('a pass for another candidate head is ignored', async () => {
    assert.equal(await ready([rcpt({ candidateHead: 'b'.repeat(40), materializedHead: 'b'.repeat(40) })], GOOD), 'stale');
  });
  test('with no approved binding at all a judge pass never counts (fail closed)', async () => {
    assert.equal(await ready([rcpt()]), 'stale');
    assert.equal(await ready([rcpt()], {}), 'stale');
  });
  test('a pass whose binding says could_not_check is not a pass', async () => {
    assert.equal(await ready([rcpt({ judge: { ...rcpt().judge!, verdict: 'could_not_check', reasonCode: 'room_error' } })], GOOD), 'stale');
  });
  test('a fail receipt always counts as the state, even with a mismatched binding: a bound pass cannot mask it', async () => {
    const fail = rcpt({ id: 'r2', state: 'fail', cause: 'judge_fail', judge: { ...rcpt().judge!, suiteDigest: 'e'.repeat(64), verdict: 'fail' } });
    assert.equal(await ready([fail], GOOD), 'fail');
    assert.equal(await ready([rcpt(), fail], GOOD), 'fail');
  });
  test('judgeReceiptBound is the one rule: both digest and image must match and neither may be empty', () => {
    assert.equal(judgeReceiptBound(rcpt(), GOOD['hidden']), true);
    assert.equal(judgeReceiptBound(rcpt(), { suiteDigest: '', imageId: '' }), false);
    assert.equal(judgeReceiptBound(rcpt(), undefined), false);
  });
});
