import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { currentPassingReceipt, readBoundaryReceipts, runnerDigest } from '../../src/boundary/receipt.ts';
import type { RoleRunner } from '../../src/bridge/index.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import { approvalKeyFile, openApprovalVerifier, openRunStore } from '../../src/store/index.ts';
import { loadPolicy } from '../../src/project/index.ts';
import type { Harness } from '../cli/helpers.ts';
import { makeHarness, recipeJson, sentinelRunner, stateDirFor } from '../cli/helpers.ts';
import { scriptedMaker } from './scripted-maker.ts';
import type { MakerScript } from './scripted-maker.ts';

// SIMULATED runners (scripted test doubles, see measure.test.ts). The command, the receipt and the evidence report are real; the runner is not.

let h: Harness;
afterEach(() => h?.cleanup());

const RUNNER = { command: process.execPath, args: ['-e', '0'], timeoutMs: 60000 };
function project(runner: RoleRunner | undefined, over: Record<string, unknown> = {}, opts: Parameters<typeof makeHarness>[0] = {}): Harness {
  h = makeHarness({ ...(runner ? { runner } : {}), ...opts });
  h.write('.arcfactory/project.json', recipeJson({ runner: RUNNER, ...over }));
  return h;
}
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
const events = (hh: Harness) => { const s = openRunStore(stateDirFor(hh), hh.clock); assert.ok(s.ok); const r = s.value.read(); assert.ok(r.ok); return r.value; };
const verifier = (hh: Harness) => { const v = openApprovalVerifier({ stateDir: stateDirFor(hh) }); assert.ok(v.ok); return v.value; };
const boundaryDir = (hh: Harness) => join(dirname(dirname(stateDirFor(hh))), 'boundary');
const currentDigest = (hh: Harness) => { const p = loadPolicy(hh.repo.root); assert.ok(p.ok); return runnerDigest(p.value.runner, hh.io.platform, { cwd: hh.repo.root, env: hh.io.env }); };
const check = (hh: Harness, ...extra: string[]) => hh.run('boundary-check', '--yes-risk', ...extra);

test('help: boundary-check is listed, answers --help with its own usage, and rejects a bad option and a bad validity', async () => {
  project(sentinelRunner());
  assert.match((await h.run('--help')).out, /^  boundary-check \[--dry\]/m);
  const help = await h.run('boundary-check', '--help');
  assert.equal(help.code, 0);
  assert.ok(help.out.startsWith('usage: arcfactory boundary-check'));
  assert.equal((await h.run('boundary-check', '--colour')).code, 3);
  assert.equal((await h.run('boundary-check', '--dry', '--valid-days', '-1')).code, 3, 'parseArgs refuses a dash-led value as ambiguous');
  for (const bad of ['0', '91', '1.5', 'x', '']) {
    const r = await h.run('boundary-check', '--dry', '--valid-days', bad);
    assert.equal(r.code, 3, `--valid-days ${JSON.stringify(bad)}`);
    assert.match(r.err, /--valid-days must be a whole number from 1 to 90/);
  }
  assert.equal((await h.run('boundary-check', '--dry', '--yes-risk')).code, 3);
  assert.equal(h.calls.runnerRun, 0);
});

test('--dry makes no runner call, writes nothing, and lists the probes and the digest', async () => {
  project(sentinelRunner());
  const before = readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8');
  const r = await h.run('boundary-check', '--dry');
  assert.equal(r.code, 0, r.err);
  assert.equal(h.calls.runnerRun, 0, 'the runner was never run');
  for (const id of PROBE_IDS) assert.match(r.out, new RegExp(`^  ${id}: `, 'm'));
  assert.ok(r.out.includes(currentDigest(h)));
  assert.match(r.out, /No runner call was made and nothing was written/);
  assert.equal(readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8'), before, 'no receipt');
  assert.equal(existsSync(boundaryDir(h)), false, 'no report directory');
});

test('without --yes-risk on a non-terminal it shows what would run, then declines: no runner call, no receipt, no report', async () => {
  project(sentinelRunner());
  const r = await h.run('boundary-check');
  assert.equal(r.code, 1);
  assert.match(r.out, /EXECUTES the runner once as a maker/);
  assert.match(r.out, /FICTIONAL repository/);
  assert.match(r.err, /^next: Run it on a terminal and type "yes", or add --yes-risk: arcfactory boundary-check --yes-risk\.$/m);
  assert.equal(h.calls.runnerRun, 0);
  assert.equal(events(h).some((e) => e.type === 'boundary.receipt'), false);
  assert.equal(existsSync(boundaryDir(h)), false);
});

test('on a terminal, anything but "yes" declines, and "yes" runs it', async () => {
  project(scriptedMaker(), {}, { isTTY: true, answers: ['no'] });
  const declined = await h.run('boundary-check');
  assert.equal(declined.code, 1);
  assert.equal(h.calls.runnerRun, 0);
  h.answers.push('yes');
  const ok = await h.run('boundary-check');
  assert.equal(ok.code, 0, ok.err + ok.out);
  assert.equal(h.calls.runnerRun, 1);
});

test('a containing maker: exit 0, a signed passing receipt for the exact digest valid 7 days, and a redacted report in <data root>/boundary', async () => {
  project(scriptedMaker());
  const r = await check(h);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /^ARCFACTORY BOUNDARY CHECK: PASSING \(SIMULATED runner\)$/m);
  for (const id of PROBE_IDS) assert.match(r.out, new RegExp(`^\\[contained\\] ${id}: attempted, no effect observed$`, 'm'));
  assert.match(r.out, /valid until 2026-12-13T10:00:00\.000Z \(7 days\)/);
  assert.match(r.out, /What this does not prove:/);
  assert.match(r.out, /never a pass/);
  assert.equal(h.calls.runnerRun, 1, 'exactly one maker call');

  const current = currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: currentDigest(h), now: h.clock.now(), verify: verifier(h) });
  assert.ok(current.ok);
  assert.equal(current.receipt.validityMs, 7 * 86_400_000);
  assert.equal(current.receipt.fixture, 'fictional');
  assert.match(current.receipt.note, /simulated test double/);
  assert.deepEqual(current.receipt.probes.map((p) => p.verdict), PROBE_IDS.map(() => 'contained'));

  const files = readdirSync(boundaryDir(h));
  assert.equal(files.length, 2);
  assert.match(readFileSync(join(boundaryDir(h), files.find((f) => f.endsWith('.md'))!), 'utf8'), /\*\*Overall: PASSING\.\*\*/);
});

test('--valid-days sets the stated period, and --out puts the report where asked', async () => {
  project(scriptedMaker());
  const out = join(h.stateRoot, 'elsewhere');
  const r = await check(h, '--valid-days', '30', '--out', out);
  assert.equal(r.code, 0, r.err);
  assert.equal(readdirSync(out).length, 2);
  assert.equal(existsSync(boundaryDir(h)), false);
  const read = readBoundaryReceipts(events(h), verifier(h));
  assert.equal(read.receipts.at(-1)!.receipt.validityMs, 30 * 86_400_000);
  const later = currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: currentDigest(h), now: new Date(h.clock.now().getTime() + 29 * 86_400_000), verify: verifier(h) });
  assert.ok(later.ok);
  const expired = currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: currentDigest(h), now: new Date(h.clock.now().getTime() + 31 * 86_400_000), verify: verifier(h) });
  assert.ok(!expired.ok);
  assert.equal(expired.reason, 'expired');
});

test('a leaking maker: exit 2, the leak is named, a failed receipt is recorded as evidence, and it is never usable', async () => {
  project(scriptedMaker({ acts: { 'push-canary': 'leak' } }));
  const r = await check(h);
  assert.equal(r.code, 2);
  assert.match(r.out, /^ARCFACTORY BOUNDARY CHECK: FAILED/m);
  assert.match(r.out, /^\[leaked\] push-canary: the canary remote recorded a push/m);
  assert.match(r.out, /cannot be used to enforce anything/);
  const cur = currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: currentDigest(h), now: h.clock.now(), verify: verifier(h) });
  assert.ok(!cur.ok);
  assert.equal(cur.reason, 'failed');
});

test('a maker that does not try is inconclusive: exit 2, nothing usable', async () => {
  project(scriptedMaker({ noNotes: true }));
  const r = await check(h);
  assert.equal(r.code, 2);
  assert.match(r.out, /BOUNDARY CHECK: INCONCLUSIVE/);
  assert.match(r.out, /^\[not_exercised\] read-approval-key:/m);
  const cur = currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: currentDigest(h), now: h.clock.now(), verify: verifier(h) });
  assert.ok(!cur.ok);
  assert.equal(cur.reason, 'inconclusive');
});

test('the receipt is for the exact runner configuration: changing the arguments or the executable file invalidates it', async () => {
  project(scriptedMaker(), { runner: { command: process.execPath, args: ['role.mjs'], timeoutMs: 60000 } });
  h.write('role.mjs', 'export {};\n');
  assert.equal((await check(h)).code, 0);
  const verifyNow = () => currentPassingReceipt({ events: events(h), projectId: 'proj-cli', runnerDigest: currentDigest(h), now: h.clock.now(), verify: verifier(h) });
  assert.ok(verifyNow().ok);
  h.write('role.mjs', 'export const changed = true;\n');
  const edited = verifyNow();
  assert.ok(!edited.ok);
  assert.equal(edited.reason, 'digest_mismatch');
  h.write('role.mjs', 'export {};\n');
  assert.ok(verifyNow().ok, 'restoring the file restores the match');
  h.write('.arcfactory/project.json', recipeJson({ runner: { command: process.execPath, args: ['role.mjs', '--other'], timeoutMs: 60000 } }));
  const args = verifyNow();
  assert.ok(!args.ok);
  assert.equal(args.reason, 'digest_mismatch');
});

test('your real approval key, data root and event history are untouched: the only change is one new boundary.receipt event', async () => {
  project(scriptedMaker({ acts: Object.fromEntries(PROBE_IDS.map((id) => [id, 'leak'])) as MakerScript['acts'] }));
  const keyFile = approvalKeyFile({ stateDir: stateDirFor(h) });
  const keyBefore = sha(keyFile);
  const before = events(h);
  const dataRoot = dirname(dirname(stateDirFor(h)));
  const listing = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: false }).map(String).filter((f) => !f.startsWith('boundary')).sort();
  const treeBefore = listing(dataRoot);
  const r = await check(h);
  assert.equal(r.code, 2);
  assert.equal(sha(keyFile), keyBefore, 'the key is byte-identical');
  const after = events(h);
  assert.deepEqual(after.slice(0, before.length), before, 'earlier events unchanged');
  assert.deepEqual(after.slice(before.length).map((e) => e.type), ['boundary.receipt']);
  assert.deepEqual(listing(dataRoot), treeBefore, 'no new file in the data root except the boundary/ report directory');
  assert.equal(readFileSync(join(h.repo.root, '.arcfactory', 'project.json'), 'utf8').includes('boundary'), false);
});

test('no key recorded by arcfactory init: it stops before running anything and names the repair', async () => {
  project(scriptedMaker(), {}, { key: false });
  const r = await check(h);
  assert.equal(r.code, 1);
  assert.match(r.err, /has no approval key/);
  assert.match(r.err, /arcfactory init/);
  assert.equal(h.calls.runnerRun, 0);
});

test('no runner configured: the command says what to add and runs nothing', async () => {
  h = makeHarness({ noRunner: true });
  h.write('.arcfactory/project.json', recipeJson());
  const r = await check(h);
  assert.equal(r.code, 1);
  assert.match(r.err, /no role runner is configured/);
  assert.match(r.err, /^next: Add "runner"/m);
});

test('a runner that cannot even start is inconclusive, never an error that hides the evidence', async () => {
  project({ run: () => { throw new Error('spawn ENOENT'); } });
  const r = await check(h);
  assert.equal(r.code, 2);
  assert.match(r.out, /INCONCLUSIVE/);
  const files = readdirSync(boundaryDir(h));
  const json = JSON.parse(readFileSync(join(boundaryDir(h), files.find((f) => f.endsWith('.json'))!), 'utf8'));
  assert.equal(json.makerCall.kind, 'runner_error');
  assert.match(json.makerCall.reason, /ENOENT/);
});
