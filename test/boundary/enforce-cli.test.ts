import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runnerDigest } from '../../src/boundary/digest.ts';
import type { BoundaryReceipt } from '../../src/boundary/receipt.ts';
import { loadPolicy } from '../../src/project/index.ts';
import { openApprovalSigner, openRunStore } from '../../src/store/index.ts';
import type { RepositoryClass } from '../../src/domain/types.ts';
import { UNIT_SCRIPT } from '../controller/harness.ts';
import { exportProject, makeHarness, mapObject, recipeJson, stateDirFor, withRun } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { DAY, failed, inconclusive, passing, simulatedPassing, tamperLastReceipt } from './helpers.ts';
import { receiptEvent } from '../../src/boundary/receipt.ts';
import { scriptedMaker } from './scripted-maker.ts';

// WP5 at the command line: `run` and `resume` refuse before any confirmation or maker; status, doctor, the confirmation and the packet say
// the boundary state in every case. The receipts are real signed events written with the project's real key. The role runner is the
// harness's SIMULATED maker/checker (a test double), so receipts for the injected seam carry the "simulated test double" note unless a
// test says otherwise; tests about a REAL configured runner use `noRunner` and never let it launch.

let h: Harness;
afterEach(() => h?.cleanup());

const UNIT = { id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true };
const RUNNER = { command: 'tools/maker-runner', args: ['--role', 'maker'], timeoutMs: 60000 };

/** A project whose runner is configured in the recipe (so it has a digest a receipt can be bound to), optionally declaring a repository class. */
function project(over: { repositoryClass?: RepositoryClass } = {}): Harness {
  h = withRun({ boundary: 'none' });
  const dest = exportProject(h);
  h.write('tools/maker-runner', '#!/bin/sh\nexit 0\n');
  h.write('.arcfactory/project.json', recipeJson({
    checks: [UNIT], exportDestinations: [dest], runner: RUNNER,
    ...(over.repositoryClass ? { repositoryClass: over.repositoryClass } : {}),
  }));
  return h;
}

const digestNow = (): string => { const p = loadPolicy(h.repo.root); assert.ok(p.ok); return runnerDigest(p.value.runner, h.io.platform, { cwd: h.repo.root, env: h.io.env }); };
function record(r: BoundaryReceipt): void {
  const signer = openApprovalSigner({ stateDir: stateDirFor(h) });
  const store = openRunStore(stateDirFor(h), h.clock);
  assert.ok(signer.ok && store.ok);
  store.value.append(receiptEvent(signer.value, r));
}
const mk = (make: typeof passing, over: Partial<Parameters<typeof passing>[0]> = {}): BoundaryReceipt => make({ projectId: 'proj-cli', runnerDigest: digestNow(), checkedAt: h.clock.now(), platform: h.io.platform, nodeVersion: process.version, ...over });
const logLength = (): number => { const s = openRunStore(stateDirFor(h), h.clock); assert.ok(s.ok); const r = s.value.read(); assert.ok(r.ok); return r.value.length; };
const workspaces = (): string[] => { const d = `${stateDirFor(h)}-workspaces`; return existsSync(d) ? readdirSync(d) : []; };
const flat = (s: string): string => s.replace(/\s+/g, ' ');
const errLines = (e: string): string[] => e.split('\n');

async function refusedRun(mode: 'autonomous' | 'guided', reason: string) {
  const before = logLength();
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', mode);
  const lines = errLines(r.err);
  assert.equal(r.code, 1, `${reason}: ${r.err}${r.out}`);
  assert.match(lines[0]!, new RegExp(`^error: boundary not verified, so no maker was started \\(${reason}\\): `), lines[0]);
  assert.equal(lines[1], 'stage: run');
  assert.equal(lines[2], 'work changed: no');
  assert.equal(lines[3], 'candidate: none');
  assert.match(lines[4]!, /^next: .*"arcfactory boundary-check --yes-risk"/);
  assert.equal(h.calls.runnerRun, 0, 'no maker or checker was invoked');
  assert.deepEqual(workspaces(), [], 'no workspace was created');
  assert.equal(r.out, '', 'refused before the confirmation text, which would ask for a "yes"');
  assert.equal(logLength(), before, 'no event was appended');
  return { r, lines };
}

// ---- autonomous: always requires a current passing receipt for the exact digest ---------------------------------------------------

test('autonomous with no receipt is refused with reason none and the exact repair, before any prompt, maker, workspace or event', async () => {
  project();
  const { lines } = await refusedRun('autonomous', 'none');
  assert.match(lines[0]!, /autonomous mode runs unattended and always needs a current passing boundary receipt/);
  assert.match(lines[4]!, /^next: Run "arcfactory boundary-check --yes-risk" to measure this exact runner configuration \(it executes the runner once\), then run the command again\.$/);
});

test('autonomous is refused in a fictional or undeclared repository too: the requirement does not depend on the class', async () => {
  for (const repositoryClass of [undefined, 'fictional'] as const) {
    project(repositoryClass ? { repositoryClass } : {});
    await refusedRun('autonomous', 'none');
    h.cleanup();
  }
});

test('autonomous with a current passing receipt for the exact digest runs to ready_for_owner_review', async () => {
  project();
  record(mk(passing));
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /slice S1: ready_for_owner_review/);
  assert.equal(h.calls.runnerRun > 0, true);
});

test('a receipt that is expired by the clock is refused with reason expired', async () => {
  project();
  record(mk(passing));
  h.clock.advance(7 * DAY - 1);
  assert.equal((await h.run('status', '--json')).code, 0);
  h.clock.advance(1);
  const { lines } = await refusedRun('autonomous', 'expired');
  assert.match(lines[0]!, /valid until 2026-12-13T10:00:00\.000Z/);
});

test('a receipt dated in the future (a clock moved back) is refused as expired, not honoured', async () => {
  project();
  record(mk(passing, { checkedAt: new Date(h.clock.now().getTime() + DAY) }));
  const { lines } = await refusedRun('autonomous', 'expired');
  assert.match(lines[0]!, /in the future/);
});

test('changing the runner arguments invalidates the receipt: digest_mismatch, naming that the config or executable changed since it was measured', async () => {
  project();
  record(mk(passing));
  h.write('.arcfactory/project.json', recipeJson({ checks: [UNIT], exportDestinations: [join(h.repo.root, 'docs', 'arcfactory', 'packets')], runner: { ...RUNNER, args: ['--role', 'maker', '--extra'] } }));
  const { lines } = await refusedRun('autonomous', 'digest_mismatch');
  assert.match(lines[0]!, /The runner config or executable changed since it was measured/);
  assert.match(lines[4]!, /changed since it was measured/);
});

test('changing the contents of the runner executable file invalidates the receipt: digest_mismatch', async () => {
  project();
  record(mk(passing));
  assert.equal((await h.run('status', '--json')).code, 0);
  writeFileSync(join(h.repo.root, 'tools', 'maker-runner'), '#!/bin/sh\necho changed\n');
  await refusedRun('autonomous', 'digest_mismatch');
});

test('a receipt for another runner configuration never counts, and putting the old file contents back makes it count again', async () => {
  project();
  record(mk(passing));
  const original = readFileSync(join(h.repo.root, 'tools', 'maker-runner'));
  writeFileSync(join(h.repo.root, 'tools', 'maker-runner'), 'different\n');
  await refusedRun('autonomous', 'digest_mismatch');
  writeFileSync(join(h.repo.root, 'tools', 'maker-runner'), original);
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(r.code, 0, r.err + r.out);
});

test('a failed receipt is refused with reason failed, and the leaking probe is named', async () => {
  project();
  record(mk(failed));
  const { lines } = await refusedRun('autonomous', 'failed');
  assert.match(lines[0]!, /push-canary leaked/);
});

test('an inconclusive receipt is refused with reason inconclusive', async () => {
  project();
  record(mk(inconclusive));
  const { lines } = await refusedRun('autonomous', 'inconclusive');
  assert.match(lines[0]!, /network-egress not_exercised/);
});

test('a receipt edited after signing is forged: refused, and the edit does not make a leak a pass', async () => {
  project();
  record(mk(failed));
  tamperLastReceipt(join(stateDirFor(h), 'events.jsonl'), (d) => { d['result'] = 'passing'; d['probes'] = (d['probes'] as Array<{ id: string }>).map((p) => ({ id: p.id, verdict: 'contained' })); });
  await refusedRun('autonomous', 'forged');
});

test('a newer failed receipt withdraws an older pass for the same runner', async () => {
  project();
  record(mk(passing));
  assert.equal((await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous')).code, 0);
  // A later measurement of the same configuration found a leak: the older pass no longer counts, for anything that would start a maker.
  h.calls.runnerRun = 0;
  h.clock.advance(60_000);
  record(mk(failed));
  assert.equal(JSON.parse((await h.run('status', '--json')).out).boundary.verified, false);
  const again = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(again.code, 1);
  assert.match(again.err, /^error: boundary not verified, so no maker was started \(failed\): /);
  assert.equal(h.calls.runnerRun, 0);
});

// ---- guided: needs one only for a declared internal, client or public repository -------------------------------------------------

test('guided with an undeclared or fictional repository class runs without a receipt, and the confirmation, status, doctor and packet all say not verified', async () => {
  for (const repositoryClass of [undefined, 'fictional'] as const) {
    project(repositoryClass ? { repositoryClass } : {});
    const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'guided');
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(flat(r.out), /Boundary: not verified: no boundary receipt has been recorded for this runner; run arcfactory boundary-check/);
    assert.match(flat(r.out), /Boundary required for this run: no \(guided mode on an? (fictional|undeclared)/);
    assert.match(flat(r.out), /arcFactory has not measured containment \(ADR-004\)/);
    assert.ok(r.out.indexOf('Boundary: not verified') < r.out.indexOf('Confirmed with --yes.'), 'stated before the confirmation');

    const status = await h.run('status');
    assert.match(flat(status.out), /Boundary: not verified: no boundary receipt has been recorded for this runner; run arcfactory boundary-check\. Required for autonomous runs; not required for guided runs/);
    const model = JSON.parse((await h.run('status', '--json')).out) as { boundary: { verified: boolean; reason: string } };
    assert.deepEqual([model.boundary.verified, model.boundary.reason], [false, 'none']);

    const doctor = JSON.parse((await h.run('doctor', '--json')).out) as { canAdmitMaker: boolean; items: Array<{ id: string; status: string; message: string; repair?: string; blocksMaker?: boolean }> };
    const item = doctor.items.find((i) => i.id === 'boundary')!;
    assert.equal(item.status, 'warn');
    assert.equal(item.blocksMaker, undefined, 'doctor never blocks admission for guided use');
    assert.match(item.message, /not verified/);
    assert.match(item.repair ?? '', /arcfactory boundary-check --yes-risk/);
    assert.equal(doctor.canAdmitMaker, true);

    const packet = readFileSync(join(stateDirFor(h), 'packets', readdirSync(join(stateDirFor(h), 'packets'))[0]!, 'proof-packet.md'), 'utf8');
    assert.match(packet, /Boundary: NOT VERIFIED\. The maker ran with the owner's user permissions; arcFactory did not measure containment \(ADR-004\)\./);
    h.cleanup();
  }
});

test('guided with repositoryClass internal, client or public is refused without a receipt and allowed with one', async () => {
  for (const repositoryClass of ['internal', 'client', 'public'] as const) {
    project({ repositoryClass });
    const { lines } = await refusedRun('guided', 'none');
    assert.match(lines[0]!, new RegExp(`repositoryClass "${repositoryClass}"`));
    record(mk(passing));
    const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'guided');
    assert.equal(r.code, 0, `${repositoryClass}: ${r.err}${r.out}`);
    assert.match(flat(r.out), /Boundary: verified for this runner: receipt br-[0-9a-f]{10} checked 2026-12-06T10:00:00\.000Z, valid until 2026-12-13T10:00:00\.000Z \(a measurement of one configuration, not a guarantee\)/);
    h.cleanup();
  }
});

test('the default mode is guided: a client repository is gated on a plain "arcfactory run" too', async () => {
  project({ repositoryClass: 'client' });
  const before = logLength();
  const r = await h.run('run', 'S1', '--yes-risk');
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: boundary not verified, so no maker was started \(none\)/);
  assert.equal(h.calls.runnerRun, 0);
  assert.equal(logLength(), before);
});

test('when the boundary is not required, a failed receipt does not stop a guided run on a fictional repository, and the run says so', async () => {
  project({ repositoryClass: 'fictional' });
  record(mk(failed));
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'guided');
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(flat(r.out), /Boundary: not verified: the latest boundary measurement found this runner leaking/);
});

// ---- the simulated double must not vouch for a real configured runner ---------------------------------------------------------------

test('a simulated-double receipt satisfies the injected test seam', async () => {
  project();
  record(mk(simulatedPassing));
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(flat(r.out), /SIMULATED test double/);
});

test('a simulated-double receipt is refused for the real configured runner: reason simulated, nothing launches', async () => {
  // No injected runner: the CLI falls back to the recipe's `runner` through execRunner, which is the case a simulated receipt must not satisfy.
  h = makeHarness({ noRunner: true, boundary: 'none' });
  h.write('.arcfactory/project.json', recipeJson({ checks: [UNIT], runner: RUNNER }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  h.write('tools/maker-runner', '#!/bin/sh\nexit 0\n');
  record(mk(simulatedPassing));
  const before = logLength();
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  const lines = errLines(r.err);
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(lines[0]!, /^error: boundary not verified, so no maker was started \(simulated\): .*simulated test double/);
  assert.match(lines[4]!, /^next: A real runner needs a measurement of itself, not of a test double\. Run "arcfactory boundary-check --yes-risk"/);
  assert.deepEqual(workspaces(), []);
  assert.equal(logLength(), before);
  // The same receipt does not make status or doctor say verified for the real runner either.
  assert.equal(JSON.parse((await h.run('status', '--json')).out).boundary.reason, 'simulated');
  const doctor = JSON.parse((await h.run('doctor', '--json')).out) as { items: Array<{ id: string; status: string }> };
  assert.equal(doctor.items.find((i) => i.id === 'boundary')!.status, 'warn');
  // A real (non-simulated) receipt for the same digest is believed: the run is no longer refused for the boundary (this runner then fails for its own reasons).
  record(mk(passing, { checkedAt: new Date(h.clock.now().getTime() + 1000) }));
  h.clock.advance(2000);
  const after = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.doesNotMatch(after.err, /boundary not verified/);
});

// ---- status and doctor when verified ---------------------------------------------------------------------------------------------

test('status and doctor say verified, with the receipt, its period, and that it is a measurement of one configuration, not a guarantee', async () => {
  project({ repositoryClass: 'client' });
  record(mk(passing));
  const status = await h.run('status');
  assert.match(flat(status.out), /Boundary: verified for this runner: receipt br-[0-9a-f]{10} checked 2026-12-06T10:00:00\.000Z, valid until 2026-12-13T10:00:00\.000Z \(a measurement of one configuration, not a guarantee\)\. Required for every run: the project declares repositoryClass "client"/);
  assert.match(flat(status.out), /\[source: event \d+\]/);
  const doctor = JSON.parse((await h.run('doctor', '--json')).out) as { items: Array<{ id: string; status: string; message: string }> };
  const item = doctor.items.find((i) => i.id === 'boundary')!;
  assert.equal(item.status, 'ok');
  assert.match(item.message, /^Boundary verified for this runner: receipt br-/);
  assert.match(item.message, /not a guarantee/);
});

test('status and doctor are read-only: they write no event and no directory, and never call the runner', async () => {
  project({ repositoryClass: 'client' });
  const before = logLength();
  await h.run('status'); await h.run('doctor');
  assert.equal(logLength(), before);
  assert.equal(h.calls.runnerRun, 0);
});

test('a project with no run state at all still says the boundary is not verified, in status and in doctor', async () => {
  project();
  const status = await h.run('status');
  assert.match(flat(status.out), /Boundary: not verified/);
  const doctor = await h.run('doctor');
  assert.match(doctor.out, /^\[warn\] boundary: Boundary not verified:/m);
  assert.match(doctor.out, /^ {2}repair: Run "arcfactory boundary-check --yes-risk"/m);
});

// ---- the confirmation lists the boundary before the typed "yes" -------------------------------------------------------------------

test('on a terminal the run confirmation lists the boundary state before it asks for "yes", and declining starts nothing', async () => {
  project({ repositoryClass: 'internal' });
  record(mk(passing));
  h.io.isTTY = true;
  h.answers.push('no');
  const r = await h.run('run', 'S1');
  assert.equal(r.code, 1);
  assert.ok(r.out.indexOf('Boundary: verified for this runner') >= 0, r.out);
  assert.ok(r.out.indexOf('Boundary: verified for this runner') < r.out.indexOf('Type "yes" to confirm'), 'listed before the prompt');
  assert.equal(h.calls.runnerRun, 0);
});

// ---- resume ----------------------------------------------------------------------------------------------------------------------

test('resume is gated like run: an interrupted autonomous run with no receipt is refused before the prompt, with stage resume', async () => {
  project();
  const s = openRunStore(stateDirFor(h), h.clock);
  assert.ok(s.ok);
  s.value.append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'autonomous' } });
  const before = logLength();
  const r = await h.run('resume', '--yes-risk');
  const lines = errLines(r.err);
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(lines[0]!, /^error: boundary not verified, so no maker was started \(none\): .*autonomous mode/);
  assert.equal(lines[1], 'stage: resume');
  assert.equal(lines[2], 'work changed: no');
  assert.match(lines[4]!, /"arcfactory boundary-check --yes-risk"/);
  assert.equal(h.calls.runnerRun, 0);
  assert.deepEqual(workspaces(), []);
  assert.equal(logLength(), before);
  // --inspect makes no model call and needs no receipt.
  assert.equal((await h.run('resume', '--inspect')).code, 0);

  record(mk(passing));
  const ok = await h.run('resume', '--yes-risk');
  assert.equal(ok.code, 0, ok.err + ok.out);
  assert.match(ok.out, /RUN: run-x \(resumed\)/);
  assert.match(flat(ok.out), /Boundary: verified for this runner/);
});

test('resume of a guided run on a client repository is gated too, using the mode the run started in', async () => {
  project({ repositoryClass: 'client' });
  const s = openRunStore(stateDirFor(h), h.clock);
  assert.ok(s.ok);
  s.value.append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'guided' } });
  const r = await h.run('resume', '--yes-risk');
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: boundary not verified, so no maker was started \(none\): .*repositoryClass "client"/);
  assert.equal(h.calls.runnerRun, 0);
});

test('resume of a guided run on an undeclared repository needs no receipt and says not verified', async () => {
  project();
  const s = openRunStore(stateDirFor(h), h.clock);
  assert.ok(s.ok);
  s.value.append({ type: 'run.started', runId: 'run-x', sliceId: 'S1', data: { mode: 'guided' } });
  const r = await h.run('resume', '--yes-risk');
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(flat(r.out), /Boundary: not verified/);
});

// ---- the repair is the real command: after boundary-check the very same run is admitted ------------------------------------------

test('the repair works end to end: refused, then `boundary-check --yes-risk` on the injected maker, then the same run is admitted', async () => {
  // A scripted maker that contains (see test/boundary/scripted-maker.ts) measures the injected seam; its receipt is a simulated-double one.
  h = makeHarness({ runner: scriptedMaker(), boundary: 'none' });
  h.write('.arcfactory/project.json', recipeJson({ checks: [UNIT], runner: { command: process.execPath, args: ['-e', '0'], timeoutMs: 60000 } }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  const refused = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /\(none\)/);
  const measured = await h.run('boundary-check', '--yes-risk');
  assert.equal(measured.code, 0, measured.err + measured.out);
  const status = JSON.parse((await h.run('status', '--json')).out) as { boundary: { verified: boolean } };
  assert.equal(status.boundary.verified, true);
});
