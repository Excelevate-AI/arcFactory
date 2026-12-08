import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPacket } from '../../src/packet/index.ts';
import { BASE, HEAD, receipt, readyInput, T1 } from './fixtures.ts';

test('a ready packet starts with the status line and states exact identities', () => {
  const { markdown } = buildPacket(readyInput());
  assert.equal(markdown.split('\n')[0], 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)');
  assert.match(markdown, new RegExp(`^\\| Base SHA \\| ${BASE} \\|`, 'm'));
  assert.match(markdown, new RegExp(`^\\| Head SHA \\| ${HEAD} \\|`, 'm'));
  assert.match(markdown, /^\| Plan revision \| 3 \|/m);
  assert.match(markdown, new RegExp(`^\\| Checks observed at \\| ${T1} \\|`, 'm'));
  assert.match(markdown, new RegExp(`^\\| Generated at \\| ${T1} \\|`, 'm'));
});

test('a not-ready packet starts with NOT READY and lists the reasons', () => {
  const { markdown } = buildPacket(readyInput({
    readiness: { state: 'not_ready', reasons: ['required check lint is blocked'] },
  }));
  assert.equal(markdown.split('\n')[0], 'NOT READY');
  assert.match(markdown, /^- required check lint is blocked$/m);
});

test('the packet has no ANSI colour codes', () => {
  const { markdown, json } = buildPacket(readyInput());
  assert.doesNotMatch(markdown + JSON.stringify(json), /\u001b\[/);
});

test('the acceptance map links each acceptance ID of the slice to its check and observed state', () => {
  const { markdown, json } = buildPacket(readyInput({
    receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint', { state: 'fail', exitCode: 1, cause: 'exit_nonzero' })],
  }));
  assert.deepEqual(json.acceptance.map((a) => [a.id, a.checkId, a.state]), [
    ['AC-1', 'unit', 'pass'],
    ['AC-2', 'unit', 'pass'],
    ['AC-2', 'lint', 'fail'],
  ]);
  assert.match(markdown, /^\| AC-2 \| A user from another team receives no excerpt \| lint \| fail \|/m);
  assert.doesNotMatch(markdown, /AC-9/);
});

test('a check without a receipt on the current head is planned, never pass', () => {
  const { json } = buildPacket(readyInput({ receipts: [receipt('r-unit', 'unit')] }));
  assert.equal(json.acceptance.find((a) => a.checkId === 'lint')?.state, 'planned');
});

test('a receipt for another head is STALE and is not counted as evidence', () => {
  const old = receipt('r-old', 'unit', { candidateHead: 'f'.repeat(40) });
  const { json, markdown } = buildPacket(readyInput({ receipts: [old, receipt('r-lint', 'lint')] }));
  assert.equal(json.receipts.find((r) => r.id === 'r-old')?.state, 'STALE');
  assert.equal(json.acceptance.find((a) => a.checkId === 'unit')?.state, 'STALE');
  assert.equal(json.status, 'not_ready');
  assert.match(json.reasons.join('\n'), /receipt r-old is for head fffffff, not candidate head 1234567/);
  assert.equal(markdown.split('\n')[0], 'NOT READY');
});

test('the receipts table shows state, cause, exit code, digest and an excerpt', () => {
  const failing = receipt('r-lint', 'lint', {
    state: 'fail', cause: 'exit_nonzero', exitCode: 1, outputExcerpt: 'lint: 2 problems | see log',
  });
  const { markdown } = buildPacket(readyInput({ receipts: [receipt('r-unit', 'unit'), failing] }));
  assert.match(markdown, /^## Check receipts$/m);
  assert.match(markdown, /^\| Receipt \| Check \| State \| Cause \| Exit code \|/m);
  assert.match(markdown, new RegExp(`^\\| r-lint \\| lint \\| fail \\| exit_nonzero \\| 1 \\| 1200 \\| ${'e'.repeat(64)} \\| lint: 2 problems \\\\\\| see log \\| receipt:r-lint \\|$`, 'm'));
});

test('checker findings carry their reproduction; known gaps, approvals and commands are listed', () => {
  const { markdown, json } = buildPacket(readyInput({
    checkerResult: {
      candidateHead: HEAD, contextId: 'ctx-checker-1', verdict: 'fail',
      findings: [{
        id: 'F-1', severity: 'blocker', summary: 'Leaks excerpt to other team',
        assertion: 'expected 403 got 200', reproduction: 'node scripts/denied-read.js --team B', acceptanceId: 'AC-2',
      }],
    },
    readiness: { state: 'not_ready', reasons: ['checker verdict is fail'] },
  }));
  assert.equal(json.checker?.verdict, 'fail');
  assert.match(markdown, /^## Checker findings$/m);
  assert.match(markdown, /^\| F-1 \| blocker \| AC-2 \| Leaks excerpt to other team \| expected 403 got 200 \| node scripts\/denied-read.js --team B \|/m);
  assert.deepEqual(json.acceptance.find((a) => a.id === 'AC-2' && a.checkId === 'lint')?.findingIds, ['F-1']);
  assert.match(markdown, /^## Known gaps\n\n- No load test was run$/m);
  assert.match(markdown, /^\| open_draft_pr \| origin\/feature-s1 \|$/m);
  assert.match(markdown, /^## Reproduction commands\n\n```\nnode --test\nnode lint.js\n```$/m);
});

test('a missing checker result is stated, not omitted', () => {
  const { markdown, json } = buildPacket(readyInput({
    checkerResult: null, readiness: { state: 'not_ready', reasons: ['no checker result'] },
  }));
  assert.equal(json.checker, null);
  assert.match(markdown, /No checker result is recorded for this candidate\./);
});

test('markdown and json are projections of one model: every json fact appears in the markdown', () => {
  const { markdown, json } = buildPacket(readyInput());
  for (const r of json.receipts) assert.ok(markdown.includes(r.id), r.id);
  for (const a of json.acceptance) assert.ok(markdown.includes(a.text), a.text);
  assert.ok(markdown.includes(json.outcome));
  assert.deepEqual(json.knownGaps, ['No load test was run']);
});

test('buildPacket refuses inputs from different projects or slices', () => {
  assert.throws(() => buildPacket(readyInput({ policy: { ...readyInput().policy, projectId: 'proj-beta' } })), /project/);
  assert.throws(() => buildPacket(readyInput({ candidate: { ...readyInput().candidate, sliceId: 'S2' } })), /slice/);
});

test('a simulated packet is prominently labelled and a real one never is', () => {
  const sim = buildPacket(readyInput({ simulated: true }));
  assert.equal(sim.json.simulated, true);
  const lines = sim.markdown.split('\n');
  assert.equal(lines[0], 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)');
  assert.match(lines[2]!, /^SIMULATED DEMO DATA/);
  const real = buildPacket(readyInput());
  assert.equal(real.json.simulated, false);
  assert.doesNotMatch(real.markdown, /SIMULATED/);
});
