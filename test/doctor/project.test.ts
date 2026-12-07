import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';

/** These simulate a POSIX host against the real filesystem; NTFS has no exec bit (the win32 resolution is covered by the simulated-win32 tests). */
const POSIX_FS = process.platform === 'win32' ? 'needs POSIX executable bits on the real filesystem' : false;
import { runDoctor } from '../../src/doctor/index.ts';
import type { DoctorReport } from '../../src/doctor/index.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';
import type { Sandbox } from './helpers.ts';

const chk = (id: string, command: string, over: Record<string, unknown> = {}) =>
  ({ id, kind: 'test', command, args: [], timeoutMs: 1000, required: true, ...over });

async function run(sb: Sandbox, over: { platform?: string; env?: Record<string, string>; probes?: object } = {}): Promise<DoctorReport> {
  return runDoctor({
    repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: { ...GOOD_PROBES, ...over.probes },
    platform: over.platform ?? process.platform, env: over.env ?? { PATH: `${sb.bin}${(over.platform ?? process.platform) === 'win32' ? ';' : ':'}${dirname(process.execPath)}` },
  });
}
const item = (r: DoctorReport, id: string) => r.items.find((i) => i.id === id)!;

test('a missing recipe blocks planning with "arcfactory start" as the one repair', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const r = await run(sb);
  assert.equal(item(r, 'project-policy').status, 'blocked');
  assert.match(item(r, 'project-policy').message, /\.arcfactory\/project\.json not found/);
  assert.equal(item(r, 'project-policy').repair, 'Run "arcfactory start" to propose .arcfactory/project.json (an existing file is never overwritten).');
  assert.equal(r.canPlan, false);
  assert.equal(r.canAdmitMaker, false);
  assert.equal(item(r, 'arcstack').status, 'blocked');
});

test('an invalid recipe blocks and lists every error', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText({ maxAttempts: 0, bogus: 1 }));
  const r = await run(sb);
  const p = item(r, 'project-policy');
  assert.equal(p.status, 'blocked');
  assert.equal(p.message, 'Recipe is invalid: bogus: unknown key; maxAttempts: must be a positive integer');
  assert.equal(p.repair, 'Fix the listed errors in .arcfactory/project.json.');
});

test('no required checks is a warning: planning is allowed, maker admission is not', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const r = await run(sb);
  assert.equal(item(r, 'checks-configured').status, 'warn');
  assert.equal(item(r, 'checks-configured').message, 'No required check is configured, so no maker can be admitted.');
  assert.equal(item(r, 'checks-configured').repair, 'Add the checks you trust to .arcfactory/project.json (AGENTS.md "commands" can guide you).');
  assert.equal(r.canPlan, true);
  assert.equal(r.canInvokeArcstack, true);
  assert.equal(r.canAdmitMaker, false);
});

test('a required check whose command cannot be found is a warning that withholds maker admission', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText({ checks: [chk('unit', 'definitely-not-installed')] }));
  const r = await run(sb);
  const c = item(r, 'check:unit');
  assert.equal(c.status, 'warn');
  assert.equal(c.message, 'Required check "unit": command "definitely-not-installed" was not found on PATH.');
  assert.equal(c.repair, 'Install "definitely-not-installed" or correct the command for check "unit" in .arcfactory/project.json.');
  assert.equal(r.canPlan, true);
  assert.equal(r.canAdmitMaker, false);
});

test('a command on PATH, an executable found by relative path, and a cwd-relative path all resolve', { skip: POSIX_FS }, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.exe('mytool');
  sb.write('scripts/run-tests', '#!/bin/sh\n');
  sb.write('pkg/bin/tool', '#!/bin/sh\n');
  const { chmodSync } = await import('node:fs');
  chmodSync(`${sb.repo}/scripts/run-tests`, 0o755);
  chmodSync(`${sb.repo}/pkg/bin/tool`, 0o755);
  sb.write('.arcfactory/project.json', recipeText({
    checks: [chk('a', 'mytool'), chk('b', './scripts/run-tests'), chk('c', './bin/tool', { cwd: 'pkg' })],
  }));
  const r = await run(sb);
  assert.deepEqual(['a', 'b', 'c'].map((id) => item(r, `check:${id}`).status), ['ok', 'ok', 'ok']);
  assert.equal(r.canAdmitMaker, true);
});

test('a non-executable file on PATH does not count, and an optional check never withholds admission', { skip: POSIX_FS }, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('scripts/readme.txt', 'text');
  sb.write('.arcfactory/project.json', recipeText({
    checks: [chk('unit', 'node'), chk('slow', './scripts/readme.txt', { required: false })],
  }));
  const r = await run(sb);
  assert.equal(item(r, 'check:unit').status, 'ok');
  assert.equal(item(r, 'check:slow').status, 'warn');
  assert.match(item(r, 'check:slow').message, /^Optional check "slow"/);
  assert.equal(r.canAdmitMaker, true);
});

test('D1: a required check that runs a package manager or reads node_modules gets a self-contained warning that never withholds admission', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText({ checks: [chk('unit', process.execPath, { args: ['node_modules/vitest/vitest.mjs'] })] }));
  const r = await run(sb);
  const w = item(r, 'checks-self-contained');
  assert.equal(w.status, 'warn');
  assert.match(w.message, /clean export of the committed candidate head/);
  assert.equal(w.blocksMaker, undefined);
  const plain = sandbox(); t.after(plain.cleanup);
  plain.write('.arcfactory/project.json', recipeText({ checks: [chk('unit', process.execPath, { args: ['scripts/check.mjs'] })] }));
  assert.equal((await run(plain)).items.some((i) => i.id === 'checks-self-contained'), false);
});
