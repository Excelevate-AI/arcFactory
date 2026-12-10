import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, mapObject, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { UNIT, events } from '../requirements/helpers.ts';
import { openRunStore } from '../../src/store/index.ts';
import { cleanupTemp, tempDir } from './helpers.ts';

let h: Harness;
afterEach(() => h?.cleanup());
after(cleanupTemp);

const CANARY = 'CANARY-HIDDEN-TEST-BODY-7731';
const ADD = `// ${CANARY}\nmodule.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n`;
const JUDGE_CHECK = { id: 'hidden', kind: 'judge', judge: { suiteId: 'hidden-1' }, timeoutMs: 60000, required: true };

function project(): Harness {
  const x = makeHarness();
  x.write('.arcfactory/project.json', recipeJson({ checks: [UNIT, JUDGE_CHECK] }));
  x.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  return x;
}

/** A suite file OUTSIDE the repository. */
function suiteFile(tests: unknown = [{ id: 't1', requirement: 'FR-1', filename: 'add.test.js', content: ADD }], name = 'suite.json'): string {
  const dir = tempDir('arcf-judge-src-');
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify({ tests }));
  return p;
}
const asTTY = (x: Harness, ...answers: string[]): void => { x.answers.push(...answers); (x.io as { isTTY: boolean }).isTTY = true; };
const approvals = (x: Harness) => events(x).filter((e) => e.type === 'judge.suite.approved');
const stateTree = (x: Harness): string[] => {
  const root = join(stateDirFor(x), 'judge');
  const out: string[] = [];
  const walk = (d: string): void => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); if (n.isDirectory()) walk(p); else out.push(p); } };
  if (existsSync(root)) walk(root);
  return out;
};

test('add needs an explicit regression choice, a file, and exactly one suite id', async () => {
  h = project();
  const f = suiteFile();
  for (const args of [['judge', 'add', 'hidden-1', '--from', f], ['judge', 'add', '--from', f, '--regression'], ['judge', 'add', 'hidden-1', '--regression'], ['judge', 'add', 'hidden-1', '--from', f, '--regression', '--no-regression']]) {
    const r = await h.run(...args);
    assert.equal(r.code, 3, `${args.join(' ')}: ${r.err}`);
  }
  assert.deepEqual(stateTree(h), []);
});

test('add refuses a source file inside the repository and stores nothing', async () => {
  h = project();
  h.write('tests-hidden.json', JSON.stringify({ tests: [{ id: 't1', requirement: 'FR-1', filename: 'a.test.js', content: ADD }] }));
  const r = await h.run('judge', 'add', 'hidden-1', '--from', join(h.repo.root, 'tests-hidden.json'), '--no-regression');
  assert.equal(r.code, 1);
  assert.match(r.err, /is inside the repository; hidden tests must never be in it/);
  assert.deepEqual(stateTree(h), []);
});

test('add refuses drafts that fail the screen (network, no assertion) and stores nothing', async () => {
  h = project();
  const net = suiteFile([{ id: 't1', requirement: 'FR-1', filename: 'a.test.js', content: "const net = require('net');\nmodule.exports = async ({ assert }) => { assert.ok(net); };\n" }]);
  const r = await h.run('judge', 'add', 'hidden-1', '--from', net, '--no-regression');
  assert.equal(r.code, 1);
  assert.match(r.err, /the suite was refused/);
  const weak = suiteFile([{ id: 't1', requirement: 'FR-1', filename: 'a.test.js', content: "module.exports = async ({ exec, assert }) => { const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0, 'exit'); };\n" }], 'weak.json');
  const w = await h.run('judge', 'add', 'hidden-1', '--from', weak, '--no-regression');
  assert.equal(w.code, 1);
  assert.deepEqual(stateTree(h), []);
  const missing = await h.run('judge', 'add', 'hidden-1', '--from', join(tempDir(), 'nope.json'), '--no-regression');
  assert.equal(missing.code, 1);
});

test('add stores the suite under the private state dir, never in the repository, and says it is not approved', async () => {
  h = project();
  const r = await h.run('judge', 'add', 'hidden-1', '--from', suiteFile(), '--regression');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stored suite hidden-1: 1 test labelled FR-1; regression suite/);
  assert.match(r.out, /digest [0-9a-f]{64}/);
  assert.match(r.out, /It is NOT approved/);
  assert.ok(stateTree(h).some((p) => p.endsWith('suite.json')));
  assert.ok(stateTree(h).some((p) => readFileSync(p, 'utf8').includes(CANARY)));
  assert.ok(stateTree(h).every((p) => p.startsWith(stateDirFor(h))));
  // nothing in the work tree
  assert.equal(readdirSync(h.repo.root).some((n) => n === 'hidden-1'), false);
  assert.equal(r.out.includes(CANARY), false);
  // write-once without --replace
  const again = await h.run('judge', 'add', 'hidden-1', '--from', suiteFile([{ id: 't1', requirement: 'FR-1', filename: 'add.test.js', content: `${ADD}// changed\n` }], 'other.json'), '--regression');
  assert.equal(again.code, 1);
});

test('list and show describe state and labels but never print test content', async () => {
  h = project();
  const empty = await h.run('judge', 'list');
  assert.equal(empty.code, 0);
  assert.match(empty.out, /No hidden suites are stored/);
  await h.run('judge', 'add', 'hidden-1', '--from', suiteFile(), '--no-regression');
  const l = await h.run('judge', 'list');
  assert.equal(l.code, 0, l.err);
  assert.match(l.out, /hidden-1/);
  assert.match(l.out, /not approved/i);
  const s = await h.run('judge', 'show', 'hidden-1');
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /FR-1: 1 hidden test/);
  assert.equal((l.out + s.out).includes(CANARY), false);
  const nope = await h.run('judge', 'show', 'nope');
  assert.notEqual(nope.code, 0);
});

test('approve without a terminal is refused and records nothing; --yes-risk does not exist', async () => {
  h = project();
  await h.run('judge', 'add', 'hidden-1', '--from', suiteFile(), '--no-regression');
  h.answers.push('yes');
  const r = await h.run('judge', 'approve', 'hidden-1', '--as', 'richard');
  assert.equal(r.code, 1);
  assert.match(r.err, /nothing was recorded/);
  assert.match(r.err, /terminal/);
  const risk = await h.run('judge', 'approve', 'hidden-1', '--as', 'richard', '--yes-risk');
  assert.equal(risk.code, 3);
  assert.equal(approvals(h).length, 0);
});

test('approve refuses a name that is not a map owner, an agent name, a missing suite, and a declined prompt', async () => {
  h = project();
  await h.run('judge', 'add', 'hidden-1', '--from', suiteFile(), '--no-regression');
  asTTY(h, 'yes');
  const notOwner = await h.run('judge', 'approve', 'hidden-1', '--as', 'mallory');
  assert.equal(notOwner.code, 1);
  assert.match(notOwner.err, /not a named owner/);
  const agent = await h.run('judge', 'approve', 'hidden-1', '--as', 'claude');
  assert.equal(agent.code, 1);
  const missing = await h.run('judge', 'approve', 'ghost', '--as', 'richard');
  assert.equal(missing.code, 1);
  h.answers.length = 0; h.answers.push('no');
  const declined = await h.run('judge', 'approve', 'hidden-1', '--as', 'richard');
  assert.equal(declined.code, 1);
  assert.equal(approvals(h).length, 0);
});

test('approve on a terminal records one signed event bound to the digest; list then says approved; a replaced suite voids it', async () => {
  h = project();
  const add = await h.run('judge', 'add', 'hidden-1', '--from', suiteFile(), '--no-regression');
  const digest = /digest ([0-9a-f]{64})/.exec(add.out)![1]!;
  asTTY(h, 'yes');
  const r = await h.run('judge', 'approve', 'hidden-1', '--as', 'richard');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Approve hidden suite hidden-1 of proj-cli as richard\./);
  assert.match(r.out, /approved: hidden suite hidden-1 /);
  assert.equal(r.out.includes(CANARY), false);
  const ev = approvals(h);
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.data['suiteDigest'], digest);
  assert.match(String(ev[0]!.data['approvalMac']), /^v2:[0-9a-f]{64}$/);
  const l = await h.run('judge', 'list');
  assert.match(l.out, /approved by richard/i);
  // approving the same digest again is refused
  asTTY(h, 'yes');
  const again = await h.run('judge', 'approve', 'hidden-1', '--as', 'richard');
  assert.equal(again.code, 1);
  assert.match(again.err, /already approved/);
  // changing the suite voids the approval
  const changed = suiteFile([{ id: 't1', requirement: 'FR-1', filename: 'add.test.js', content: `${ADD}// edited\n` }], 'changed.json');
  const rep = await h.run('judge', 'add', 'hidden-1', '--from', changed, '--no-regression', '--replace');
  assert.equal(rep.code, 0, rep.err);
  const after2 = await h.run('judge', 'show', 'hidden-1');
  assert.doesNotMatch(after2.out, /approved by richard/i);
  assert.match(after2.out, /changed|not approved/i);
  assert.equal(approvals(h).length, 1);
});

test('a forged approval record (bad signature) does not approve the suite and is reported', async () => {
  h = project();
  const add = await h.run('judge', 'add', 'hidden-1', '--from', suiteFile(), '--no-regression');
  const digest = /digest ([0-9a-f]{64})/.exec(add.out)![1]!;
  const store = openRunStore(stateDirFor(h), h.clock);
  assert.ok(store.ok);
  store.value.append({ type: 'judge.suite.approved', runId: 'judge', data: { projectId: 'proj-cli', suiteId: 'hidden-1', suiteDigest: digest, approver: 'richard', approvalId: 'forged-1', at: '2026-12-06T10:00:00.000Z', approvalMac: `v2:${'0'.repeat(64)}` } });
  const l = await h.run('judge', 'list');
  assert.doesNotMatch(l.out, /approved by/i);
  assert.match(l.out, /NOT APPROVED, a record did not verify/);
  const s = await h.run('judge', 'show', 'hidden-1');
  assert.doesNotMatch(s.out, /approved by richard/i);
});

test('the usage line names judge and an unknown subcommand is a usage error', async () => {
  h = project();
  const r = await h.run('judge', 'bogus');
  assert.equal(r.code, 3);
  assert.match(r.err, /usage: arcfactory judge add/);
  const none = await h.run('judge');
  assert.equal(none.code, 3);
});
