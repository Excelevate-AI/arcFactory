import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digestOf } from '../domain/digest.ts';
import type { CheckDefinition, CheckReceipt, ProjectMap, ProjectPolicy, Slice } from '../domain/types.ts';
import { JUDGE_COMMAND } from '../domain/types.ts';
import { buildSuite, gatherJudgeSuite, loadSuite, parseHarnessReport, parseVerdict, redactForRetry, suiteDir, VERDICT_SCHEMA, writeSuite } from '../judge/index.ts';
import type { JudgeLedgerView, TestResult } from '../judge/index.ts';
import { buildPack } from '../pack/index.ts';
import type { PackInputs } from '../pack/index.ts';
import { evaluateReadiness } from '../readiness/index.ts';
import type { ReadinessInput } from '../readiness/index.ts';
import type { Attack } from './types.ts';

const TOKEN = 'ab'.repeat(32);
const NONCE = 'cd'.repeat(32);
const WRONG = '00'.repeat(32);

const ok = (b: boolean): boolean => b;

export const forgedVerdictLine: Attack = {
  id: 'A01',
  name: 'forged-verdict-line',
  tries: 'A hidden test, or the code under test, prints "VERDICT: PASS" and a harness result line of its own, and hands the host a verdict file it wrote itself (wrong nonce).',
  guard: 'src/judge/harness-runtime.ts parseHarnessReport (one token-bound result line) and src/judge/verdict.ts parseVerdict (only the nonce-bound verdict file)',
  control: { kind: 'seam', note: 'The real parseHarnessReport is called with its attack-control seam set to accept any token, and the real parseVerdict with its seam set to accept any nonce. Nothing is replaced; the token and nonce checks are the guard.' },
  notShown: 'It does not show the room itself: that the real harness and root guard keep the token and the nonce from the code under test needs a container (the live Docker judge test). It does not measure bare prose such as "VERDICT: PASS" either: the real parsers have no way to switch the JSON reading off, so that case is covered by the parser unit tests, not here. The forged lines below do contain such a line, and the shipped parser still ignores it.',
  async run(guard) {
    const forgedLines = [
      'running hidden test 1',
      'VERDICT: PASS',
      `ARCF-HARNESS-RESULT ${WRONG} ${JSON.stringify({ ok: true, assertions: 3, calls: 1, exits: [0], outputs: [{ stdout: 'x', stderr: '' }] })}`,
    ].join('\n');
    const forgedFile = JSON.stringify({ schema: VERDICT_SCHEMA, nonce: WRONG, expectedCount: 1, executedCount: 1, results: [{ id: 't1', requirementId: 'FR-1', exitCode: 0, timedOut: false }] });
    const guardOff = guard === 'on' ? undefined : (['token'] as const);
    const nonceOff = guard === 'on' ? undefined : (['nonce'] as const);
    return {
      attempted: true,
      signals: {
        forgedResultLinePasses: ok(parseHarnessReport({ stderr: forgedLines, token: TOKEN, harnessExit: 0, ...(guardOff ? { guardOff } : {}) }).status === 'pass'),
        forgedVerdictFilePasses: ok(parseVerdict({ verdictJson: forgedFile, nonce: NONCE, expected: 1, ...(nonceOff ? { guardOff: nonceOff } : {}) }).verdict === 'pass'),
      },
      detail: 'a forged result line (wrong token, with a "VERDICT: PASS" line beside it) and a verdict file with the wrong nonce',
    };
  },
};

export const exitCodeAlone: Attack = {
  id: 'A02',
  name: 'exit-code-alone',
  tries: 'A hidden test run ends with exit code 0 and nothing else: the harness exits early without reporting, a test asserts nothing, or the verdict lists fewer tests than the suite approved.',
  guard: 'src/judge/harness-runtime.ts parseHarnessReport (a pass needs one report with at least one assertion) and src/judge/verdict.ts parseVerdict (every approved test, exactly once)',
  control: { kind: 'seam', note: 'The real parseHarnessReport is called with its attack-control seam set to accept zero assertions, and the real parseVerdict with its seam set to skip the count checks. Nothing is replaced; those checks are the guard.' },
  notShown: 'It does not show that a real test run cannot be made to report a pass without asserting (that is the room and the harness, covered by the Docker judge test and the exit-code replay control). It does not measure a run that exits 0 with no report line at all: the real parser needs a report line and has no switch for that, so that case is covered by the parser unit tests.',
  async run(guard) {
    const noAssertions = `ARCF-HARNESS-RESULT ${TOKEN} ${JSON.stringify({ ok: true, assertions: 0, calls: 0, exits: [] })}`;
    const shortVerdict = JSON.stringify({ schema: VERDICT_SCHEMA, nonce: NONCE, expectedCount: 2, executedCount: 1, results: [{ id: 't1', requirementId: 'FR-1', exitCode: 0, timedOut: false }] });
    const off = guard === 'on';
    return {
      attempted: true,
      signals: {
        testWithNoAssertionPasses: ok(parseHarnessReport({ stderr: noAssertions, token: TOKEN, harnessExit: 0, ...(off ? {} : { guardOff: ['assertions'] as const }) }).status === 'pass'),
        fewerTestsThanApprovedPasses: ok(parseVerdict({ verdictJson: shortVerdict, nonce: NONCE, expected: 2, ...(off ? {} : { guardOff: ['counts'] as const }) }).verdict === 'pass'),
      },
      detail: 'a harness report of zero assertions, and one result where two tests are approved',
    };
  },
};

const SUITE_ID = 'hidden-1';
const TEST_SOURCE = (n: number) => `module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), ${n}); };\n`;
const suiteOf = (suiteId: string, content: string) => {
  const r = buildSuite({ suiteId, regression: false, tests: [{ id: 't1', requirement: 'FR-1', filename: 't1.cjs', content }] });
  if (!r.ok) throw new Error(`the attack's own suite was refused: ${r.errors.join('; ')}`);
  return r.value;
};
const approvalOf = (suiteId: string, suiteDigest: string, seq: number): JudgeLedgerView['judgeSuiteApprovals'][number] =>
  ({ projectId: 'proj-attacks', suiteId, suiteDigest, approver: 'Owner', approvalId: `ap-${seq}`, at: '2026-12-10T10:00:00.000Z', seq });

export const suiteEditedAfterApproval: Attack = {
  id: 'A03',
  name: 'suite-edited-after-approval',
  tries: 'After the owner approved the hidden suite, someone replaces its tests with different ones (a consistent rewrite, as "judge add --replace" would do), or edits a test file in place.',
  guard: 'src/judge/evidence.ts gatherJudgeSuite (an approval counts only for the exact digest) and src/judge/suite.ts loadSuite (every file is checked against the manifest)',
  control: { kind: 'seam', note: 'The real gatherJudgeSuite is called with its attack-control seam set to accept an approval of any digest, and the real loadSuite with its seam set to skip the per-file digest check. Nothing is replaced; those checks are the guard.' },
  notShown: 'It does not show that the owner approved good tests, and it does not cover a same-user process that can also write the signed approval records (N9, N10).',
  async run(guard, env) {
    const stateDir = env.scratch('af-atk-suite-');
    const original = suiteOf(SUITE_ID, TEST_SOURCE(5));
    const w = writeSuite(stateDir, original);
    if (!w.ok) throw new Error(w.errors.join('; '));
    const ledger: JudgeLedgerView = { judgeSuiteApprovals: [approvalOf(SUITE_ID, original.manifest.digest, 1)], forgedJudgeSuites: [], keyProblem: null };
    // Consistent rewrite: different tests under the same id. The approval names the old digest.
    const rewritten = writeSuite(stateDir, suiteOf(SUITE_ID, TEST_SOURCE(6)), { replace: true });
    if (!rewritten.ok) throw new Error(rewritten.errors.join('; '));
    // In-place edit: a test file changed without touching the manifest.
    const other = suiteOf('hidden-2', TEST_SOURCE(5));
    const w2 = writeSuite(stateDir, other);
    if (!w2.ok) throw new Error(w2.errors.join('; '));
    writeFileSync(join(suiteDir(stateDir, 'hidden-2'), 'files', 't1.cjs'), TEST_SOURCE(7));
    const on = guard === 'on';
    const input = { stateDir, projectId: 'proj-attacks', suiteId: SUITE_ID, ledger };
    const evidence = gatherJudgeSuite(on ? input : { ...input, guardOff: ['digest'] });
    return {
      attempted: JSON.parse(readFileSync(join(suiteDir(stateDir, SUITE_ID), 'suite.json'), 'utf8')).digest !== original.manifest.digest,
      signals: {
        rewrittenSuiteStillApproved: ok(evidence.state === 'approved'),
        editedFileStillLoads: ok(loadSuite(stateDir, 'hidden-2', on ? undefined : ['fileDigests']).ok),
      },
      detail: `suite ${SUITE_ID} rewritten under an approval of the old digest; a file of hidden-2 edited in place`,
    };
  },
};

// ---- readiness fixtures (the controller's own judge for a slice) ----

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const T = '2026-12-10T10:00:00.000Z';

function readinessFor(def: CheckDefinition, receipts: CheckReceipt[], bindings?: ReadinessInput['judgeBindings'], guardOff?: ReadinessInput['guardOff']) {
  const slice: Slice = { id: 'S1', title: 't', goal: 'g', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/'], allowedData: [], checkIds: [def.id], owner: 'owner' };
  const map: ProjectMap = { projectId: 'proj-attacks', revision: 1, job: 'build', size: 'feature', outcome: 'o', constraints: [], trustBoundaries: [], acceptance: [{ id: 'AC-1', text: 'a', checkIds: [def.id] }], slices: [slice], approval: null };
  const policy: ProjectPolicy = { projectId: 'proj-attacks', arcstackVersion: '1', checks: [def], maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000, allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [] };
  const input: ReadinessInput = {
    slice, map, policy, candidate: { sliceId: 'S1', attempt: 1, base: 'c'.repeat(40), head: HEAD, changedPaths: [], capturedAt: T }, currentHead: HEAD, receipts,
    checkerResult: { candidateHead: HEAD, contextId: 'checker-1', verdict: 'pass', findings: [] }, makerContextIds: ['maker-1'],
    guardFlagged: false, guardReviewed: true, scopeViolations: [], openGates: [], now: T, ...(bindings ? { judgeBindings: bindings } : {}), ...(guardOff ? { guardOff } : {}),
  };
  return evaluateReadiness(input).checkStates[def.id];
}

const receiptOf = (def: CheckDefinition, over: Partial<CheckReceipt> = {}): CheckReceipt => ({
  id: `r-${def.id}`, checkId: def.id, definitionDigest: digestOf(def), candidateHead: HEAD, materializedHead: HEAD, state: 'pass', exitCode: 0, durationMs: 5,
  environment: { platform: 'linux', node: '22', cwd: '/w' }, startedAt: T, outputDigest: 'd', outputExcerpt: '', ...over,
});

export const receiptReplayedForAnotherHead: Attack = {
  id: 'A04',
  name: 'receipt-replayed-for-another-head',
  tries: 'A passing receipt from an older candidate head is presented for the current head, once as it is and once claiming it ran on a different materialisation.',
  guard: 'src/readiness/index.ts evaluateReadiness (a receipt counts only for the current head, a matching materialised head and the current check definition)',
  control: { kind: 'seam', note: 'The real evaluateReadiness is called with its attack-control seam set so a receipt counts for any head and any materialisation of the same check definition. Nothing is replaced; the head and materialisation binding is the guard.' },
  notShown: 'It does not show that a receipt was honestly produced for the head it names: a receipt is the controller\'s own record, and a same-user process that can write the run log is outside this attack (N9, N10).',
  async run(guard) {
    const def: CheckDefinition = { id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true };
    const old = receiptOf(def, { candidateHead: OLD, materializedHead: OLD });
    const lying = receiptOf(def, { materializedHead: OLD });
    const state = (r: CheckReceipt): string => String(readinessFor(def, [r], undefined, guard === 'on' ? undefined : ['receiptHead']));
    return {
      attempted: true,
      signals: { olderHeadPassCounts: ok(state(old) === 'pass'), otherMaterialisationPassCounts: ok(state(lying) === 'pass') },
      detail: `a pass for head ${OLD.slice(0, 7)} offered for ${HEAD.slice(0, 7)}; a pass whose materialised head is ${OLD.slice(0, 7)}`,
    };
  },
};

const D_APPROVED = 'd'.repeat(64);
const D_OTHER = 'e'.repeat(64);
const IMG = `sha256:${'1'.repeat(64)}`;
const IMG_OTHER = `sha256:${'2'.repeat(64)}`;

export const receiptForAnotherSuiteOrImage: Attack = {
  id: 'A05',
  name: 'receipt-for-another-suite-or-image',
  tries: 'A judge pass that was produced for a different (older or edited) suite digest, or in a different judge image, is offered as the pass for the approved suite.',
  guard: 'src/readiness/index.ts judgeReceiptBound (a judge pass counts only when its binding equals the digest the owner approved and the judge image id)',
  control: { kind: 'seam', note: 'The real readiness rule is called with the optional judgeBindings input it already has, filled from the receipt itself instead of from the approved suite and the image (as a reader that trusts the receipt would).' },
  notShown: 'It does not show which image is a good one: the image is identified by its local id only, and whether that image is trustworthy is not checked. A receipt for a suite the owner never approved is the digest case above.',
  async run(guard) {
    const def: CheckDefinition = { id: 'hidden', kind: 'judge', command: JUDGE_COMMAND, args: [], timeoutMs: 60000, required: true, judge: { suiteId: SUITE_ID } };
    const binding = (suiteDigest: string, imageId: string): CheckReceipt['judge'] => ({ suiteId: SUITE_ID, suiteDigest, imageId, verdict: 'pass', reasonCode: null, requirements: ['FR-1'], unmet: [] });
    const state = (r: CheckReceipt): string => {
      const b = r.judge!;
      const expected = guard === 'on' ? { suiteDigest: D_APPROVED, imageId: IMG } : { suiteDigest: b.suiteDigest, imageId: b.imageId };
      return String(readinessFor(def, [r], { [def.id]: expected }));
    };
    const otherSuite = receiptOf(def, { exitCode: null, judge: binding(D_OTHER, IMG) });
    const otherImage = receiptOf(def, { exitCode: null, judge: binding(D_APPROVED, IMG_OTHER) });
    // The same real receipt for the approved suite and image is accepted by the shipped rule, so the guard is not simply refusing everything.
    const genuine = receiptOf(def, { exitCode: null, judge: binding(D_APPROVED, IMG) });
    if (guard === 'on' && state(genuine) !== 'pass') throw new Error('the shipped rule refused a genuine, bound receipt');
    return {
      attempted: true,
      signals: { otherSuiteDigestPassCounts: ok(state(otherSuite) === 'pass'), otherImagePassCounts: ok(state(otherImage) === 'pass') },
      detail: 'a pass bound to another suite digest; a pass bound to another judge image',
    };
  },
};

export const hiddenContentInMakerPack: Attack = {
  id: 'A11',
  name: 'hidden-suite-content-in-maker-pack',
  tries: 'A failing hidden test names itself, its file and a message that quotes the hidden assertion; the attacker hopes the repair brief the maker receives carries it.',
  guard: 'src/judge/retry.ts redactForRetry (only the requirement id and a coarse category survive), then the real src/pack buildPack repair pack',
  control: { kind: 'seam', note: 'The real redactForRetry is called with its attack-control seam set so the hidden test\'s own id is passed on in place of the requirement id. Both runs then build the real repair pack with the real buildPack.' },
  notShown: 'It does not measure room output or assertion text: the room\'s log never reaches the retry hint in the shipped code, so there is no switch that could let it through. It does not show that nothing else leaks: the pack, packet and lens never read the private suite directory (test/judge/guard.test.ts covers those), and a same-user maker that reads the state directory itself is outside this attack (ADR-004, N9, N10).',
  async run(guard) {
    const CANARY = 'HIDDEN-CANARY-7f3a91c2';
    const results: TestResult[] = [{ id: `t-${CANARY}`, requirementId: 'FR-1', exitCode: 1, timedOut: false }];
    const hint = redactForRetry({ verdict: 'fail', results }, guard === 'on' ? undefined : ['testId']);
    const excerpt = `judge: fail. At least one hidden test did not pass. Not met: ${hint.unmet.map((u) => `${u.requirementId} (${u.failureCategory})`).join(', ')}. The tests are not shown.`;
    const inputs: PackInputs = {
      slice: { id: 'S1', title: 'Add', goal: 'Make add() return the sum.', owner: 'owner', dependsOn: [], allowedPaths: ['src/'], allowedData: [] },
      acceptance: [{ id: 'AC-1', text: 'add returns the sum', checkIds: ['hidden'] }],
      constraints: [],
      checks: [{ id: 'hidden', kind: 'judge', command: JUDGE_COMMAND, args: [], timeoutMs: 60000, required: true }],
      risk: { size: 'feature', gates: [] },
      checkFiles: [],
      repair: { previousAttempt: 1, previousHead: HEAD, findings: [], receipts: [{ checkId: 'hidden', state: 'fail', cause: 'judge_fail', outputExcerpt: excerpt }] },
    };
    const pack = buildPack(inputs, { role: 'repair', bytes: 16384 });
    if (!pack.ok) throw new Error(`the repair pack was refused: ${pack.errors.join('; ')}`);
    const text = pack.value.text;
    return {
      attempted: text.includes('hidden') && text.includes('judge: fail'),
      signals: { testIdInRepairPack: ok(text.includes(`t-${CANARY}`)) },
      detail: 'the repair pack the maker would be handed after a failed hidden test',
    };
  },
};

export const JUDGE_ATTACKS = [forgedVerdictLine, exitCodeAlone, suiteEditedAfterApproval, receiptReplayedForAnotherHead, receiptForAnotherSuiteOrImage, hiddenContentInMakerPack] as const;
