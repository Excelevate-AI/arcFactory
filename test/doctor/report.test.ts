import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { runDoctor } from '../../src/doctor/index.ts';
import { initApprovalKey } from '../../src/store/index.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';

const nodeCheck = { id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true };

test('a healthy project reports every item ok, in runtime, state, project order', { skip: process.platform === 'win32' ? 'simulates a POSIX host against the real filesystem; NTFS has no exec bit' : false }, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText({ checks: [nodeCheck] }));
  assert.ok(initApprovalKey({ stateDir: sb.state, clock: { now: () => new Date('2026-12-06T10:00:00.000Z') } }).ok, 'the owner has run arcfactory init');
  const report = await runDoctor({
    repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: GOOD_PROBES,
    platform: 'linux', env: { PATH: dirname(process.execPath) },
  });
  assert.deepEqual(report.items.map((i) => [i.id, i.status]), [
    ['node', 'ok'], ['git', 'ok'], ['git-repository', 'ok'], ['claude', 'ok'], ['arcstack', 'ok'], ['node-on-path', 'ok'],
    ['state-dir', 'ok'], ['approval-key', 'ok'], ['project-policy', 'ok'], ['checks-configured', 'ok'], ['check:unit', 'ok'],
  ]);
  assert.equal(report.canInvokeArcstack, true);
  assert.equal(report.canAdmitMaker, true);
  assert.equal(report.canPlan, true);
});

test('a missing Claude Code CLI blocks with one named repair and stops arcStack, but later items still report', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText({ checks: [nodeCheck] }));
  const report = await runDoctor({
    repoRoot: sb.repo, stateDirResolver: resolver(sb.state),
    probes: { ...GOOD_PROBES, probeClaude: async () => null },
    platform: 'linux', env: { PATH: dirname(process.execPath) },
  });
  const claude = report.items.find((i) => i.id === 'claude')!;
  assert.equal(claude.status, 'blocked');
  assert.equal(claude.message, 'Claude Code CLI not found on PATH.');
  assert.equal(claude.repair, 'Install Claude Code (https://claude.com/claude-code), then open a new terminal so "claude --version" works.');
  const arc = report.items.find((i) => i.id === 'arcstack')!;
  assert.equal(arc.status, 'warn');
  assert.match(arc.message, /not checked/);
  assert.equal(report.canInvokeArcstack, false);
  assert.equal(report.canAdmitMaker, false);
  assert.equal(report.items.at(-1)!.id, 'check:unit');
});
