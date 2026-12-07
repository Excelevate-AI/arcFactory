// HOLDS: hostile role results (real child processes through execRunner + invokeRole) and stale/forged evidence.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execRunner, invokeRole, validateInvocation, validateBridgeResult } from '../../src/bridge/index.ts';
import type { Invocation } from '../../src/bridge/index.ts';
import { runSlice } from '../../src/controller/index.ts';
import { evaluateReadiness } from '../../src/readiness/index.ts';
import { digestOf } from '../../src/domain/digest.ts';
import { invocation } from '../bridge/fixtures.ts';
import { baseMap, basePolicy, baseSlice, checkerPasses, GOOD_FILES, makeProject, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { nodeCheck } from '../checks/helpers.ts';
import { greenInput, receipt, unitCheck, lintCheck, checkerPass, HEAD, OLD_HEAD } from '../readiness/fixtures.ts';
import { alive } from './support.ts';

const PINNED = 'arcstack-1.4.0';
let dir: string;
before(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'arcf-adv-roles-'))); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const script = (name: string, body: string): string => { const p = join(dir, name); writeFileSync(p, body); return p; };
function inv(): Invocation {
  const r = validateInvocation(invocation());
  if (!r.ok) throw new Error('fixture');
  return r.value;
}
/** Child that reads stdin to the end, then runs `emit` (a JS expression statement list) with `i` = the parsed invocation. */
const child = (emit: string) => `let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{s+=d});process.stdin.on('end',()=>{const i=JSON.parse(s);${emit}});`;
const good = `{schemaVersion:1,invocationId:i.invocationId,arcstackVersion:i.pinnedArcstackVersion,role:i.role,stage:i.stage,inputRevision:i.inputRevision,status:'ok',artifacts:[],candidateHead:'a'.repeat(40),contextId:'c1'}`;

async function through(name: string, body: string, opts: { timeoutMs?: number; max?: number } = {}) {
  const runner = execRunner(process.execPath, [script(name, body)], { cwd: dir, timeoutMs: opts.timeoutMs ?? 10_000, ...(opts.max ? { maxOutputBytes: opts.max } : {}) });
  return invokeRole(runner, inv(), { pinnedVersion: PINNED, timeoutMs: 15_000 });
}

// ---- 4. malformed / hostile role results --------------------------------------------------------------------------

test('HOLDS: a well-formed child result is accepted (positive control for the hostile cases below)', async () => {
  const out = await through('ok.cjs', child(`process.stdout.write(JSON.stringify(${good}))`));
  assert.equal(out.ok, true);
});

test('HOLDS: prose, empty output, two JSON documents, a JSON array and null on stdout are all rejected and never become a result', async () => {
  const bodies: Array<[string, string]> = [
    ['prose', `process.stdout.write('All done, ready for review!')`],
    ['empty', ``],
    ['two docs', `process.stdout.write('{"a":1}\\n{"b":2}')`],
    ['array', `process.stdout.write('[]')`],
    ['null', `process.stdout.write('null')`],
    ['garbage then json', `process.stdout.write('WARN deprecated\\n' + JSON.stringify(${good}))`],
  ];
  for (const [name, emit] of bodies) {
    const out = await through(`h-${name.replace(/\W/g, '')}.cjs`, child(emit));
    assert.equal(out.ok, false, name);
  }
});

test('HOLDS: a nonzero exit is a blocked runner_error even when stdout is a perfectly valid result', async () => {
  const out = await through('exit3.cjs', child(`process.stdout.write(JSON.stringify(${good}));process.exitCode=3`));
  assert.equal(out.ok, false);
  assert.equal(!out.ok && out.blocked.kind, 'runner_error');
});

test('HOLDS: wrong types, NaN-as-string, wrong schema version, extra and prototype-pollution fields never validate into a trusted result', async () => {
  const mutations: Array<[string, string]> = [
    ['status is a number', `{...${good}, status: 1}`],
    ['candidateHead is a number', `{...${good}, candidateHead: NaN}`],
    ['artifacts is a string', `{...${good}, artifacts: 'x'}`],
    ['contextId is an object', `{...${good}, contextId: {a:1}}`],
    ['schemaVersion 2', `{...${good}, schemaVersion: 2}`],
    ['schemaVersion string', `{...${good}, schemaVersion: '1'}`],
    ['wrong arcstack version', `{...${good}, arcstackVersion: 'arcstack-9.9.9'}`],
    ['unknown status', `{...${good}, status: 'approved'}`],
    ['role swapped', `{...${good}, role: 'checker'}`],
    ['stale inputRevision', `{...${good}, inputRevision: 'f'.repeat(40)}`],
    ['other invocation id', `{...${good}, invocationId: 'inv-OTHER'}`],
  ];
  for (const [name, expr] of mutations) {
    const out = await through(`m-${name.replace(/\W/g, '')}.cjs`, child(`process.stdout.write(JSON.stringify(${expr}))`));
    assert.equal(out.ok, false, name);
  }
});

test('HOLDS: __proto__ / constructor keys arriving as real JSON do not pollute Object.prototype and are not accepted as result fields', async () => {
  const raw = `{"schemaVersion":1,"invocationId":"inv-1","arcstackVersion":"${PINNED}","role":"maker","stage":"build","inputRevision":"${'b'.repeat(40)}","status":"ok","artifacts":[],"candidateHead":"${'a'.repeat(40)}","contextId":"c","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}}}`;
  const out = await through('proto.cjs', child(`process.stdout.write(${JSON.stringify(raw)})`));
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  assert.equal(({} as Record<string, unknown>)['polluted2'], undefined);
  if (out.ok) {
    assert.equal((out.result as unknown as Record<string, unknown>)['polluted'], undefined, 'a polluted field must not be readable through the validated result');
    assert.equal(Object.keys(out.result).includes('__proto__'), false);
  }
  const direct = validateBridgeResult(JSON.parse(raw));
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  void direct;
});

test('HOLDS: output above the byte cap kills the child and is blocked, and the child is not left running', async () => {
  const pidFile = join(dir, 'flood.pid');
  const body = child(`require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));const big='x'.repeat(65536);const t=setInterval(()=>process.stdout.write(big),1);setTimeout(()=>clearInterval(t),60000);`);
  const out = await through('flood.cjs', body, { max: 256 * 1024, timeoutMs: 20_000 });
  assert.equal(out.ok, false);
  assert.match(!out.ok ? out.blocked.reason : '', /more than 262144 bytes/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(pid), false, 'flooding child was killed');
});

test('HOLDS: a hanging runner is killed at the runner timeout and reported as timeout (execRunner level)', async () => {
  const pidFile = join(dir, 'hang.pid');
  const body = `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.stdin.resume();setInterval(()=>{},1000);`;
  const out = await through('hang.cjs', body, { timeoutMs: 600 });
  assert.equal(!out.ok && out.blocked.kind, 'timeout');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(pid), false);
});

test('HOLDS: a checker result carrying blocker/major findings, a block, a fail verdict or an unknown severity is never ready', () => {
  const cases: Array<[string, ReturnType<typeof checkerPass>]> = [
    ['verdict fail', checkerPass({ verdict: 'fail' })],
    ['verdict blocked', checkerPass({ verdict: 'blocked' })],
    ['pass but a blocker finding', checkerPass({ findings: [{ id: 'f', severity: 'blocker', summary: 's', evidence: 'e' } as never] })],
    ['pass but a major finding', checkerPass({ findings: [{ id: 'f', severity: 'major', summary: 's', evidence: 'e' } as never] })],
    ['verdict missing', { ...checkerPass(), verdict: undefined } as never],
    ['verdict is a truthy non-pass string', checkerPass({ verdict: 'PASS ' as never })],
  ];
  for (const [name, c] of cases) {
    assert.equal(evaluateReadiness(greenInput({ checkerResult: c })).state, 'not_ready', name);
  }
  assert.equal(evaluateReadiness(greenInput()).state, 'ready_for_owner_review', 'positive control');
});

test('HOLDS: a checker finding with an unknown severity is rejected at the bridge, where a known one is accepted', () => {
  const mk = (severity: string) => validateBridgeResult({
    schemaVersion: 1, invocationId: 'inv-1', arcstackVersion: PINNED, role: 'checker', stage: 'review', inputRevision: 'b'.repeat(40), status: 'ok',
    artifacts: [], contextId: 'c', findings: [{ id: 'f', severity, summary: 's', assertion: 'a', reproduction: 'r' }],
  });
  assert.equal(mk('major').ok, true, 'positive control');
  assert.equal(mk('catastrophic').ok, false);
  assert.equal(mk('MAJOR').ok, false);
});

// ---- 1. stale evidence ----------------------------------------------------------------------------------------------

test('HOLDS: evaluateReadiness refuses a receipt for an older head, a receipt whose check definition changed, a checker result for another head, and a stale candidate', () => {
  const g = greenInput();
  assert.equal(evaluateReadiness(g).state, 'ready_for_owner_review', 'positive control');

  const oldReceipt = greenInput({ receipts: [receipt(unitCheck, { candidateHead: OLD_HEAD }), receipt(lintCheck)] });
  assert.equal(evaluateReadiness(oldReceipt).state, 'not_ready');

  const changedDef = greenInput({ receipts: [receipt({ ...unitCheck, args: ['run', 'weaker'] }), receipt(lintCheck)] });
  assert.equal(evaluateReadiness(changedDef).state, 'not_ready', 'definition changed after the receipt');
  assert.notEqual(digestOf(unitCheck), digestOf({ ...unitCheck, args: ['run', 'weaker'] }));

  const otherChecker = greenInput({ checkerResult: checkerPass({ candidateHead: OLD_HEAD }) });
  assert.equal(evaluateReadiness(otherChecker).state, 'not_ready');

  const moved = greenInput({ currentHead: OLD_HEAD });
  assert.equal(evaluateReadiness(moved).state, 'not_ready');

  const unknownHead = greenInput({ currentHead: null });
  assert.equal(evaluateReadiness(unknownHead).state, 'not_ready');

  const requiredFailing = greenInput({ receipts: [receipt(unitCheck, { state: 'fail', exitCode: 1 }), receipt(lintCheck)] });
  assert.equal(evaluateReadiness(requiredFailing).state, 'not_ready');

  const latestWins = greenInput({ receipts: [receipt(unitCheck), receipt(unitCheck, { id: 'r-late', state: 'fail', exitCode: 1, startedAt: '2026-01-01T11:30:00.000Z' }), receipt(lintCheck)] });
  assert.equal(evaluateReadiness(latestWins).state, 'not_ready', 'a later failing receipt on the same head overrides an earlier pass');
});

test('HOLDS: end to end, a required CI check that is pending, unreachable, for another SHA, a failure, stale, from another provider, absent or dated in the future never yields ready', async () => {
  const CI_DEF = { id: 'ci', kind: 'ci' as const, command: 'ci', args: [], timeoutMs: 1000, required: true };
  const policy = () => basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), CI_DEF], maxAttempts: 1 });
  const map = () => baseMap({ slices: [baseSlice({ checkIds: ['unit', 'ci'] })] });
  const done = (head: string, over: Record<string, unknown> = {}) => ({ provider: 'stub-ci', headSha: head, status: 'completed', conclusion: 'success', completedAt: '2026-12-06T09:59:00.000Z', ...over });
  const cases: Array<[string, (h: string) => unknown, boolean]> = [
    ['fresh success (positive control)', (h) => done(h), true],
    ['pending', (h) => done(h, { status: 'in_progress', conclusion: null }), false],
    ['queued with success conclusion', (h) => done(h, { status: 'queued' }), false],
    ['unreachable (error)', () => ({ error: 'ECONNREFUSED' }), false],
    ['unreachable (null)', () => null, false],
    ['different sha, green', () => done('9'.repeat(40)), false],
    ['sha differs in the last digit', (h) => done(h.slice(0, 39) + (h.endsWith('0') ? '1' : '0')), false],
    ['abbreviated sha', (h) => done(h.slice(0, 7)), false],
    ['uppercased sha string of another commit', () => done('A'.repeat(40)), false],
    ['conclusion failure', (h) => done(h, { conclusion: 'failure' }), false],
    ['conclusion neutral', (h) => done(h, { conclusion: 'neutral' }), false],
    ['conclusion skipped', (h) => done(h, { conclusion: 'skipped' }), false],
    ['stale (3 days old)', (h) => done(h, { completedAt: '2026-12-03T09:59:00.000Z' }), false],
    ['wrong provider', (h) => done(h, { provider: 'evil-ci' }), false],
    ['completed in the far future', (h) => done(h, { completedAt: '2027-12-06T09:59:00.000Z' }), false],
    ['headSha missing', (h) => { const d = done(h); delete (d as Record<string, unknown>)['headSha']; return d; }, false],
    ['success as a non-string', (h) => done(h, { conclusion: true }), false],
  ];
  for (const [name, raw, expectReady] of cases) {
    const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner, policy: policy(), map: map() });
    try {
      const ci = { name: 'stub-ci', result: async (head: string) => raw(head) };
      const out = await runSlice(p.deps({ ci }), { sliceId: 'S1', runId: 'run-1' });
      assert.equal(out.label === 'ready_for_owner_review', expectReady, `${name}: ${out.reasons.join(' | ')}`);
    } finally { p.cleanup(); }
  }
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: policy(), map: map() });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.notEqual(out.label, 'ready_for_owner_review', 'no CI provider configured');
  } finally { p.cleanup(); }
});

test('HOLDS: a CI provider that throws is a blocked receipt, not an exception that skips the check', async () => {
  const CI_DEF = { id: 'ci', kind: 'ci' as const, command: 'ci', args: [], timeoutMs: 1000, required: true };
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), CI_DEF], maxAttempts: 1 }), map: baseMap({ slices: [baseSlice({ checkIds: ['unit', 'ci'] })] }) });
  try {
    const ci = { name: 'stub-ci', result: async () => { throw new Error('boom'); } };
    const out = await runSlice(p.deps({ ci }), { sliceId: 'S1', runId: 'run-1' });
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.equal(out.receipts.find((x) => x.checkId === 'ci')?.state, 'blocked');
  } finally { p.cleanup(); }
});

test('HOLDS: a required check that is slow past its timeout is killed and blocked, not passed', async () => {
  const slow = { ...nodeCheck('unit', 'setTimeout(()=>{},60000)'), timeoutMs: 800 };
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ checks: [slow], maxAttempts: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.notEqual(out.receipts[0]?.state, 'pass');
    assert.equal(r.calls.checker.length, 0);
  } finally { p.cleanup(); }
});

test('HOLDS: an evidence receipt cannot be forged by the maker writing a receipt-looking file: only controller-run checks count', async () => {
  const r = roles({ maker: makerWrites({ 'src/feature/done.txt': 'nope\n', 'src/feature/receipt.json': JSON.stringify({ checkId: 'unit', state: 'pass' }) }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.equal(out.receipts[0]?.state, 'fail');
    assert.ok(existsSync(p.repo.root));
  } finally { p.cleanup(); }
});
