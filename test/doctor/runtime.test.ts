import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { runDoctor } from '../../src/doctor/index.ts';
import type { DoctorProbes } from '../../src/doctor/index.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';

async function doctorWith(probes: Partial<DoctorProbes>, env: Record<string, string> = { PATH: dirname(process.execPath) }) {
  const sb = sandbox();
  try {
    sb.write('.arcfactory/project.json', recipeText());
    return await runDoctor({
      repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: { ...GOOD_PROBES, ...probes }, platform: 'linux', env,
    });
  } finally { sb.cleanup(); }
}
const item = (r: Awaited<ReturnType<typeof doctorWith>>, id: string) => r.items.find((i) => i.id === id)!;

test('Node must be at least 22.18', async () => {
  const old = item(await doctorWith({ nodeVersion: () => 'v22.17.9' }), 'node');
  assert.equal(old.status, 'blocked');
  assert.equal(old.message, 'Node 22.17.9 is older than the required 22.18.');
  assert.equal(old.repair, 'Install Node.js 22.18 or newer from https://nodejs.org and reopen the terminal.');
  assert.equal(item(await doctorWith({ nodeVersion: () => 'v22.18.0' }), 'node').status, 'ok');
  assert.equal(item(await doctorWith({ nodeVersion: () => 'v24.1.0' }), 'node').status, 'ok');
  assert.equal(item(await doctorWith({ nodeVersion: () => 'v20.19.0' }), 'node').status, 'blocked');
});

test('Git must be present, at least 2.30, and support worktrees', async () => {
  const none = await doctorWith({ probeGit: async () => null });
  assert.equal(item(none, 'git').status, 'blocked');
  assert.equal(item(none, 'git').message, 'Git not found on PATH.');
  assert.equal(item(none, 'git').repair, 'Install Git 2.30 or newer (on Windows, Git for Windows) and reopen the terminal.');
  assert.equal(none.canInvokeArcstack, false);

  const old = item(await doctorWith({ probeGit: async () => ({ version: '2.29.2', worktree: true, inRepo: true }) }), 'git');
  assert.equal(old.status, 'blocked');
  assert.equal(old.message, 'Git 2.29.2 is older than the required 2.30.');
  assert.equal(item(await doctorWith({ probeGit: async () => ({ version: '2.30.0', worktree: true, inRepo: true }) }), 'git').status, 'ok');
  assert.equal(item(await doctorWith({ probeGit: async () => ({ version: '2.45.1.windows.1', worktree: true, inRepo: true }) }), 'git').status, 'ok');

  const noWt = item(await doctorWith({ probeGit: async () => ({ version: '2.43.0', worktree: false, inRepo: true }) }), 'git');
  assert.equal(noWt.status, 'blocked');
  assert.equal(noWt.message, 'Git 2.43.0 does not support "git worktree".');
});

test('a directory that is not a Git work tree blocks with git init as the one repair', async () => {
  const r = await doctorWith({ probeGit: async () => ({ version: '2.43.0', worktree: true, inRepo: false }) });
  assert.equal(item(r, 'git-repository').status, 'blocked');
  assert.equal(item(r, 'git-repository').repair, 'Run "git init" in the project directory (or open the repository root).');
});

test('arcStack must match the pinned version exactly', async () => {
  const wrong = item(await doctorWith({ probeArcstackVersion: async () => ({ version: '1.3.0' }) }), 'arcstack');
  assert.equal(wrong.status, 'blocked');
  assert.equal(wrong.message, 'arcStack 1.3.0 is installed but the project pins 1.2.3.');
  assert.equal(wrong.repair, 'Install arcStack 1.2.3 in Claude Code, or change the arcstackVersion pin in .arcfactory/project.json after review.');
  const absent = item(await doctorWith({ probeArcstackVersion: async () => null }), 'arcstack');
  assert.equal(absent.status, 'blocked');
  assert.equal(absent.message, 'arcStack plugin not found in Claude Code.');
  assert.equal(absent.repair, 'Install arcStack 1.2.3 in Claude Code (/plugin), then run doctor again.');
});

test('hooks need node on PATH', async () => {
  const r = await doctorWith({}, { PATH: '/nonexistent-dir' });
  assert.equal(item(r, 'node-on-path').status, 'blocked');
  assert.equal(item(r, 'node-on-path').repair, 'Add the Node.js install directory to PATH; arcStack hooks run "node".');
  assert.equal(r.canInvokeArcstack, false);
});
