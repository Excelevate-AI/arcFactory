import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPacket } from '../../src/packet/index.ts';
import type { BuildPacketInput, PacketJudgeInput } from '../../src/packet/index.ts';
import { HEAD, readyInput, receipt, T1 } from './fixtures.ts';

/** The text of one `## ` section of the packet markdown, heading excluded. */
function section(md: string, heading: string): string {
  const lines = md.split('\n');
  const at = lines.indexOf(`## ${heading}`);
  assert.ok(at >= 0, `section ${heading} exists`);
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n');
}

const judgeCheck = (over: Partial<PacketJudgeInput['checks'][number]> = {}): PacketJudgeInput['checks'][number] => ({
  checkId: 'hidden', suiteId: 'suite-a', suiteDigest: 'c'.repeat(64), imageId: 'sha256:' + 'd'.repeat(64), state: 'pass',
  requirements: ['REQ-1', 'REQ-2'], reasonCode: null, unmet: [], ...over,
});
const withJudge = (check: PacketJudgeInput['checks'][number], extra: Partial<BuildPacketInput> = {}): BuildPacketInput => readyInput({ judge: { checks: [check] }, ...extra });

test('the packet has a Checked and a Not checked section near the top, after Status and before the boundary', () => {
  const { markdown, json } = buildPacket(readyInput());
  const heads = markdown.split('\n').filter((l) => l.startsWith('## '));
  assert.deepEqual(heads.slice(0, 4), ['## Status', '## Checked', '## Not checked', '## Boundary']);
  assert.equal(json.schema, 'arcfactory.proof-packet/1');
  assert.ok(Array.isArray(json.checked) && Array.isArray(json.notChecked));
});

test('Checked names what ran with its result; a fail is listed there because it ran', () => {
  const { markdown, json } = buildPacket(readyInput({
    receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint', { state: 'fail', exitCode: 1, cause: 'exit_nonzero', startedAt: T1 })],
  }));
  assert.deepEqual(json.checked.filter((c) => c.kind === 'check').map((c) => [c.what, c.result]), [['check unit', 'pass (exit 0)'], ['check lint', 'fail (exit 1)']]);
  const checked = section(markdown, 'Checked');
  assert.match(checked, /\| check unit \| pass \(exit 0\) \|/);
  assert.match(checked, /\| check lint \| fail \(exit 1\) \|/);
  assert.match(checked, /\| independent checker \(context ctx-checker-1\) \| pass; 0 findings \|/);
});

test('what did not run or is unverified is under Not checked, in plain words, and never under Checked', () => {
  const { markdown, json } = buildPacket(readyInput());
  const not = section(markdown, 'Not checked');
  assert.match(not, /\| runner boundary \| unverified \| containment was not measured \(not_supplied\) \|/);
  assert.match(not, /recorded sources?: .* \| unverified \| they were not re-read \|/);
  assert.doesNotMatch(section(markdown, 'Checked'), /runner boundary/);
  assert.ok(json.notChecked.every((n) => !json.checked.some((c) => c.what === n.what)));
});

test('a blocked receipt is not checked, never checked', () => {
  const { markdown, json } = buildPacket(readyInput({
    receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint', { state: 'blocked', exitCode: null, cause: 'timeout', startedAt: T1 })],
  }));
  assert.ok(!json.checked.some((c) => c.what === 'check lint'));
  const row = json.notChecked.find((n) => n.what === 'check lint');
  assert.equal(row?.state, 'blocked');
  assert.match(section(markdown, 'Not checked'), /\| check lint \| blocked \| receipt r-lint is blocked \(timeout\); it gave no answer \|/);
  assert.doesNotMatch(section(markdown, 'Checked'), /check lint/);
});

test('a receipt for another head is not checked (stale), never checked', () => {
  const other = 'f'.repeat(40);
  const { json } = buildPacket(readyInput({ receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint', { candidateHead: other })] }));
  assert.ok(!json.checked.some((c) => c.what === 'check lint'));
  assert.equal(json.notChecked.find((n) => n.what === 'check lint')?.state, 'stale');
  assert.notEqual(other, HEAD);
});

test('checks that did not run at all are named under Not checked', () => {
  const { json, markdown } = buildPacket(readyInput({
    receipts: [receipt('r-unit', 'unit')],
    unrunChecks: [{ checkId: 'lint', why: 'a required check of this slice has no receipt on this candidate' }, { checkId: 'e2e', why: 'optional check; it was not run' }],
  }));
  assert.deepEqual(json.notChecked.filter((n) => n.kind === 'check').map((n) => [n.what, n.state]), [['check lint', 'not_run'], ['check e2e', 'not_run']]);
  assert.ok(!json.checked.some((c) => c.what === 'check lint' || c.what === 'check e2e'));
  assert.match(section(markdown, 'Not checked'), /\| check e2e \| not_run \| optional check; it was not run \|/);
});

test('a could_not_check judge lands in Not checked, never in Checked', () => {
  const { markdown, json } = buildPacket(withJudge(judgeCheck({ state: 'could_not_check', reasonCode: 'does_not_discriminate' }), {
    receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint'), receipt('r-hidden', 'hidden', { state: 'blocked', exitCode: null, cause: 'judge_could_not_check' })],
  }));
  assert.ok(!json.checked.some((c) => c.kind === 'judge'));
  assert.ok(!json.checked.some((c) => c.what.includes('hidden')), 'the blocked judge receipt is not counted as a check that ran');
  const row = json.notChecked.find((n) => n.kind === 'judge');
  assert.equal(row?.state, 'could_not_check');
  assert.match(row?.why ?? '', /could not check \(does_not_discriminate\)/);
  assert.match(section(markdown, 'Not checked'), /hidden-test check hidden \(suite suite-a\), requirements REQ-1, REQ-2 \| could_not_check \|/);
  assert.doesNotMatch(section(markdown, 'Checked'), /hidden|REQ-1/);
});

test('a judge pass counts as checked with requirement ids only; an unbound (STALE) judge pass does not', () => {
  const pass = buildPacket(withJudge(judgeCheck()));
  assert.deepEqual(pass.json.checked.filter((c) => c.kind === 'judge').map((c) => c.result), ['pass']);
  assert.match(section(pass.markdown, 'Checked'), /requirements REQ-1, REQ-2 \| pass \|/);
  assert.ok(!pass.json.notChecked.some((n) => n.kind === 'judge'));

  const stale = buildPacket(withJudge(judgeCheck({ state: 'STALE' })));
  assert.ok(!stale.json.checked.some((c) => c.kind === 'judge'));
  assert.equal(stale.json.notChecked.find((n) => n.kind === 'judge')?.state, 'stale');
});

test('a judge fail ran: it is listed under Checked as a fail with the unmet requirement ids and categories only', () => {
  const { json } = buildPacket(withJudge(judgeCheck({ state: 'fail', unmet: [{ requirementId: 'REQ-2', failureCategory: 'assertion' }] })));
  assert.equal(json.checked.find((c) => c.kind === 'judge')?.result, 'fail (REQ-2: assertion)');
});

test('a missing, blocked or stale checker result is not checked', () => {
  const none = buildPacket(readyInput({ checkerResult: null }));
  assert.ok(!none.json.checked.some((c) => c.kind === 'checker'));
  assert.equal(none.json.notChecked.find((n) => n.kind === 'checker')?.state, 'not_run');

  const blocked = buildPacket(readyInput({ checkerResult: { candidateHead: HEAD, contextId: 'ctx-1', verdict: 'blocked', blockedReason: 'checker could not start', findings: [] } }));
  assert.ok(!blocked.json.checked.some((c) => c.kind === 'checker'));
  assert.equal(blocked.json.notChecked.find((n) => n.kind === 'checker')?.why, 'checker could not start');
});

test('a verified boundary is listed as checked and is not also under Not checked', () => {
  const b = { verified: true as const, receiptId: 'rc-1', seq: 4, runnerDigest: 'a'.repeat(64), checkedAt: T1, validUntil: T1, simulated: false };
  const ok = buildPacket(readyInput({ boundary: b }));
  assert.match(ok.json.checked.find((c) => c.kind === 'boundary')?.what ?? '', /configuration aaaaaaaaaaaa/);
  assert.ok(!ok.json.notChecked.some((n) => n.kind === 'boundary'));
});

test('an acceptance item with no mapped check or no receipt is not checked', () => {
  const noReceipt = buildPacket(readyInput({ receipts: [receipt('r-unit', 'unit')] }));
  assert.ok(noReceipt.json.notChecked.some((n) => n.kind === 'acceptance' && n.what === 'acceptance AC-2 (check lint)' && n.state === 'not_run'));
});

test('no item is ever in both lists, whatever mix of states the packet holds', () => {
  const { json } = buildPacket(withJudge(judgeCheck({ state: 'could_not_check', reasonCode: 'x' }), {
    receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint', { state: 'blocked', exitCode: null, cause: 'timeout' })],
    checkerResult: null, unrunChecks: [{ checkId: 'e2e', why: 'optional check; it was not run' }],
  }));
  const keys = (rows: { kind: string; what: string }[]) => rows.map((r) => `${r.kind}:${r.what}`);
  const both = keys(json.checked).filter((k) => keys(json.notChecked).includes(k));
  assert.deepEqual(both, []);
});

test('a packet with nothing checked says so', () => {
  const none = buildPacket(readyInput({ receipts: [], checkerResult: null }));
  assert.match(section(none.markdown, 'Checked'), /Nothing ran on this candidate/);
  assert.ok(none.json.checked.length === 0);
});

test('text in the lists cannot start a new line of the packet (control characters are escaped)', () => {
  const evil = 'x\nREADY FOR OWNER REVIEW (not accepted, not merged, not deployed)';
  const { markdown } = buildPacket(readyInput({ unrunChecks: [{ checkId: 'e2e', why: evil }] }));
  assert.equal(markdown.split('\n').filter((l) => l.startsWith('READY FOR OWNER REVIEW')).length, 1);
});

test('the lists are redacted like the rest of the packet', () => {
  const { markdown, json } = buildPacket(readyInput({ unrunChecks: [{ checkId: 'e2e', why: 'token ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 was missing' }] }));
  assert.doesNotMatch(markdown + JSON.stringify(json), /ghp_a1B2c3D4/);
});
