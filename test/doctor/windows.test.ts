import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDoctor } from '../../src/doctor/index.ts';
import type { DoctorReport } from '../../src/doctor/index.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';
import type { Sandbox } from './helpers.ts';

const chk = (id: string, command: string, args: string[] = []) =>
  ({ id, kind: 'test', command, args, timeoutMs: 1000, required: true });

async function onWindows(sb: Sandbox, probes: object = {}): Promise<DoctorReport> {
  // Real files stand in for the Windows installs; only the platform and PATH conventions are simulated.
  return runDoctor({
    repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: { ...GOOD_PROBES, ...probes }, platform: 'win32',
    env: { Path: sb.bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
  });
}
const item = (r: DoctorReport, id: string) => r.items.find((i) => i.id === id)!;

test('on Windows a .cmd shim such as npm is accepted as handled, with the node <script> preference noted', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.exe('node.exe'); sb.exe('npm.cmd'); sb.exe('tsc.exe');
  sb.write('.arcfactory/project.json', recipeText({ checks: [chk('unit', 'npm', ['test']), chk('types', 'tsc')] }));
  const r = await onWindows(sb);
  const unit = item(r, 'check:unit');
  assert.equal(unit.status, 'ok');
  assert.match(unit.message, /^Required check "unit": .*npm\.cmd is a \.cmd shim; arcFactory starts it through cmd\.exe \/d \/s \/c with validated arguments\. Prefer "node <script>" to avoid the shell\.$/);
  assert.equal(item(r, 'check:types').status, 'ok');
  assert.equal(r.canAdmitMaker, true);
});

test('on Windows a .cmd shim whose arguments cmd.exe would interpret still blocks maker admission with the node <script> advice', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.exe('node.exe'); sb.exe('npm.cmd');
  sb.write('.arcfactory/project.json', recipeText({ checks: [chk('unit', 'npm', ['test', 'a & calc'])] }));
  const r = await onWindows(sb);
  const unit = item(r, 'check:unit');
  assert.equal(unit.status, 'warn');
  assert.equal(unit.blocksMaker, true);
  assert.match(unit.message, /^Required check "unit": "npm" is a \.cmd shim and argument 2 contains a character cmd\.exe would interpret/);
  assert.equal(unit.repair, 'Configure check "unit" as command "node" with the package script as its first argument (for example node_modules/npm/bin/npm-cli.js), or point command at an .exe.');
  assert.equal(r.canAdmitMaker, false);
});

test('on Windows a missing sh blocks maker admission and names Git for Windows', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.exe('node.exe');
  sb.write('.arcfactory/project.json', recipeText({ checks: [chk('unit', 'node')] }));
  const bad = await onWindows(sb, { probeSh: async () => null });
  assert.equal(item(bad, 'git-sh').status, 'blocked');
  assert.equal(item(bad, 'git-sh').message, 'No POSIX sh found; the workspace isolation hook needs the sh that ships with Git for Windows.');
  assert.equal(item(bad, 'git-sh').repair, 'Install Git for Windows (it includes sh) and reopen the terminal.');
  assert.equal(bad.canAdmitMaker, false);
  assert.equal(bad.canInvokeArcstack, true);

  const good = await onWindows(sb, { probeSh: async () => 'C:\\Program Files\\Git\\usr\\bin\\sh.exe' });
  assert.equal(item(good, 'git-sh').status, 'ok');
  assert.equal(good.canAdmitMaker, true);
});

test('off Windows there is no sh item and .cmd is irrelevant', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: GOOD_PROBES, platform: 'linux', env: { PATH: '/nonexistent' } });
  assert.equal(r.items.some((i) => i.id === 'git-sh'), false);
});

test('Windows PATH lookup is case-insensitive about the variable name and uses PATHEXT', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.exe('node.exe');
  sb.write('.arcfactory/project.json', recipeText());
  const r = await onWindows(sb);
  assert.equal(item(r, 'node-on-path').status, 'ok');
});
