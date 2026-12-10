// The floor shows the hidden-test judge's verdict per slice: a word, requirement ids and a fixed reason code, and nothing the hidden tests contain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFloorModel } from '../../src/floor/model.ts';
import type { FloorInputs } from '../../src/floor/model.ts';
import { renderFloorFragment, renderFloorPage } from '../../src/floor/render.ts';
import { JUDGE_COMMAND } from '../../src/domain/types.ts';
import type { CheckDefinition, EventType, ProjectMap, ProjectPolicy, RunEvent } from '../../src/domain/types.ts';
import type { JudgeSuiteEvidence } from '../../src/judge/evidence.ts';
import { BASE, NOW, receiptData, unitCheck } from '../status/fixtures.ts';
import { parseHtml } from './html.ts';

const SUITE = 'suite-a';
const DIGEST = 'a'.repeat(64);
const hiddenCheck: CheckDefinition = { id: 'hidden', kind: 'judge', command: JUDGE_COMMAND, args: [], timeoutMs: 60000, required: true, judge: { suiteId: SUITE } };
const policy: ProjectPolicy = {
  projectId: 'judge-floor', arcstackVersion: '1.2.3', checks: [unitCheck, hiddenCheck], maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000,
  allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [], repositoryClass: 'internal',
};
const mkSlice = (id: string, checkIds: string[]) => ({ id, title: `Slice ${id}`, goal: 'goal', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/'], allowedData: [], checkIds, owner: 'richard', covers: ['FR-1'] });
const map = (): ProjectMap => ({
  projectId: 'judge-floor', revision: 3, job: 'build', size: 'feature', outcome: 'x', constraints: [], trustBoundaries: [],
  acceptance: [{ id: 'AC-1', text: 'works', checkIds: ['unit', 'hidden'] }],
  slices: [mkSlice('J1', ['unit', 'hidden']), mkSlice('J2', ['unit', 'hidden']), mkSlice('P1', ['unit'])], approval: null,
});
const approved = (digest = DIGEST): JudgeSuiteEvidence => ({ state: 'approved', suiteId: SUITE, digest, regression: false, requirements: ['FR-1', 'FR-2'], approval: { approver: 'richard', approvalId: 'ap-9', at: NOW, seq: 3 } });
const HEAD = 'abcdef1' + '2'.repeat(33);

type JudgeData = Record<string, unknown>;
function log(sliceId: string, state: 'pass' | 'fail' | 'blocked', judge: JudgeData | undefined, over: object = {}): RunEvent[] {
  const events: RunEvent[] = [];
  const push = (type: EventType, data: Record<string, unknown>, extra: Partial<RunEvent> = {}) => {
    events.push({ seq: events.length + 1, ts: new Date(Date.UTC(2026, 11, 6, 9, 0, events.length + 1)).toISOString(), type, data, runId: `run-${sliceId}`, sliceId, ...extra });
  };
  push('run.started', { mode: 'guided' });
  push('slice.admitted', { owner: 'richard', planRevision: 3, size: 'feature', requiredGates: [], mode: 'guided' });
  push('candidate.captured', { base: BASE, head: HEAD, changedPaths: ['src/a.ts'] }, { attempt: 1 });
  push('check.receipt', receiptData(unitCheck, HEAD, 'pass', '2026-12-06T09:30:00.000Z'), { attempt: 1 });
  push('check.receipt', receiptData(hiddenCheck, HEAD, state, '2026-12-06T09:31:00.000Z', { ...(judge ? { judge } : {}), ...over }), { attempt: 1 });
  return events;
}
const binding = (over: JudgeData = {}): JudgeData => ({
  suiteId: SUITE, suiteDigest: DIGEST, imageId: 'sha256:' + 'b'.repeat(64), verdict: 'pass', reasonCode: null, requirements: ['FR-1', 'FR-2'], unmet: [], ...over,
});
const inputs = (events: RunEvent[], over: Partial<FloorInputs> = {}): FloorInputs => ({ policy, map: map(), events, now: NOW, judgeSuites: { [SUITE]: approved() }, ...over });
const judgeOf = (i: FloorInputs, id = 'J1') => buildFloorModel(i).slices.find((s) => s.id === id)!.judge;

test('a judge pass bound to the approved suite shows as passed, with requirement ids only', () => {
  const j = judgeOf(inputs(log('J1', 'pass', binding())));
  assert.equal(j?.length, 1);
  assert.equal(j![0]!.verdict, 'pass');
  assert.deepEqual(j![0]!.requirements, ['FR-1', 'FR-2']);
  assert.equal(j![0]!.reason, null);
  const html = renderFloorFragment(buildFloorModel(inputs(log('J1', 'pass', binding()))));
  assert.match(html, /Hidden tests hidden: passed/);
  assert.match(html, /Hidden-test judge/);
});

test('a judge pass is never shown green when the suite is not the approved one, or when no evidence was supplied', () => {
  for (const evidence of [{ [SUITE]: approved('c'.repeat(64)) }, { [SUITE]: { state: 'not_approved' as const, suiteId: SUITE, digest: DIGEST, regression: false, requirements: ['FR-1'] } }, undefined]) {
    const i = inputs(log('J1', 'pass', binding()));
    if (evidence === undefined) delete i.judgeSuites; else i.judgeSuites = evidence;
    const j = judgeOf(i);
    assert.equal(j![0]!.verdict, 'stale');
    assert.match(renderFloorFragment(buildFloorModel(i)), /Hidden tests hidden: stale/);
  }
});

test('could_not_check is shown as its own answer, with its fixed reason code, and not as a pass', () => {
  const events = log('J1', 'blocked', binding({ verdict: 'could_not_check', reasonCode: 'does_not_discriminate' }), { cause: 'judge_could_not_check', exitCode: null });
  const m = buildFloorModel(inputs(events));
  const j = m.slices.find((s) => s.id === 'J1')!.judge![0]!;
  assert.equal(j.verdict, 'could_not_check');
  assert.equal(j.reason, 'does_not_discriminate');
  const html = renderFloorFragment(m);
  assert.match(html, /Hidden tests hidden: could not check \(not a pass\)/);
  assert.match(html, /reason does_not_discriminate/);
  assert.doesNotMatch(html, /Hidden tests hidden: passed/);
  assert.match(html, /<a class="chip tone-attention" href="#ev-5"><svg[^>]*>(?:(?!<\/svg>)[^])*<\/svg><span>Hidden tests hidden: could not check/);
  assert.ok(!/tone-pass"[^>]*>(?:(?!<\/a>|<\/li>)[\s\S])*could not check/.test(html), 'a could_not_check chip is not drawn as a pass');
});

test('a suite that was not approved gives a could_not_check receipt with its fixed cause', () => {
  const events = log('J1', 'blocked', undefined, { cause: 'judge_suite_not_approved', exitCode: null });
  const j = judgeOf(inputs(events, { judgeSuites: { [SUITE]: { state: 'not_approved', suiteId: SUITE, digest: DIGEST, regression: false, requirements: ['FR-1'] } } }))![0]!;
  assert.equal(j.verdict, 'could_not_check');
  assert.equal(j.reason, 'judge_suite_not_approved');
  assert.deepEqual(j.requirements, ['FR-1'], 'with no binding, the requirement ids come from the suite evidence');
});

test('a judge fail lists the unmet requirement ids with their coarse category', () => {
  const j = judgeOf(inputs(log('J1', 'fail', binding({ verdict: 'fail', unmet: [{ requirementId: 'FR-2', failureCategory: 'assertion_failed' }] }))))![0]!;
  assert.equal(j.verdict, 'fail');
  assert.deepEqual(j.unmet, [{ requirementId: 'FR-2', category: 'assertion_failed' }]);
});

test('nothing but ids, a verdict word and a fixed code reaches the page: a canary in the receipt, the evidence and the binding never appears', () => {
  const CANARY = 'CANARY_HIDDEN_TEST_NAME';
  const events = log('J1', 'blocked', binding({
    verdict: 'could_not_check', reasonCode: `${CANARY}_reason`, requirements: ['FR-1', `${CANARY}-not-an-id`], testId: CANARY, file: `tests/${CANARY}.js`, source: `assert(${CANARY})`,
    unmet: [{ requirementId: 'FR-2', failureCategory: CANARY }],
  }), { cause: 'judge_could_not_check', outputExcerpt: `${CANARY} failed at line 3`, exitCode: null });
  const m = buildFloorModel(inputs(events));
  const all = [JSON.stringify(m), renderFloorFragment(m), renderFloorPage(m, { mode: 'static' }), renderFloorPage(m, { mode: 'live' })].join('\n');
  assert.doesNotMatch(all, /CANARY/);
  const j = m.slices.find((s) => s.id === 'J1')!.judge![0]!;
  assert.deepEqual(j.requirements, ['FR-1']);
  assert.equal(j.reason, 'judge_could_not_check', 'a reason code outside the fixed vocabulary is dropped; the fixed cause stands in');
});

test('a slice with no judge check has no judge view; a slice nobody started shows the judge as not run yet', () => {
  const m = buildFloorModel(inputs(log('J1', 'pass', binding())));
  assert.equal(m.slices.find((s) => s.id === 'P1')!.judge, undefined);
  const j2 = m.slices.find((s) => s.id === 'J2')!.judge![0]!;
  assert.equal(j2.verdict, 'planned');
  assert.equal(j2.word, 'not run yet');
  assert.equal(m.slices.find((s) => s.id === 'P1')!.state, 'ready');
});

test('the static page and the live fragment carry the same judge markup, and it is well formed with no new attributes', () => {
  const m = buildFloorModel(inputs(log('J1', 'blocked', binding({ verdict: 'could_not_check', reasonCode: 'room_error' }), { cause: 'judge_could_not_check', exitCode: null })));
  for (const mode of ['static', 'live'] as const) {
    const page = renderFloorPage(m, { mode });
    const p = parseHtml(page);
    assert.deepEqual(p.errors, []);
    assert.ok(page.includes(renderFloorFragment(m, { mode })));
    assert.match(page, /Hidden-test judge verdict for J1/);
  }
  const html = renderFloorFragment(m);
  assert.equal(/\son[a-z]+=|\sstyle=|<form|<input/i.test(html), false);
});

test('the floor stays read-only: building and rendering the judge view does not change the inputs', () => {
  const i = inputs(log('J1', 'pass', binding()));
  const before = JSON.stringify(i);
  renderFloorPage(buildFloorModel(i), { mode: 'live' });
  assert.equal(JSON.stringify(i), before);
});
