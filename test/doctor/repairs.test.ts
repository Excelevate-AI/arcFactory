import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDoctor } from '../../src/doctor/index.ts';
import { GOOD_PROBES, recipeText, refusing, resolver, sandbox } from './helpers.ts';

test('NFR-08: in a fully broken environment every blocked item has exactly one non-empty single-line repair', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const r = await runDoctor({
    repoRoot: sb.repo, stateDirResolver: refusing('HOME is unset'), platform: 'win32', env: { Path: '' },
    probes: {
      nodeVersion: () => 'v18.0.0', probeGit: async () => null, probeClaude: async () => null,
      probeArcstackVersion: async () => null, probeSh: async () => null,
    },
  });
  const blocked = r.items.filter((i) => i.status === 'blocked');
  assert.deepEqual(blocked.map((i) => i.id), ['node', 'git', 'claude', 'node-on-path', 'state-dir', 'git-sh']);
  for (const b of blocked) {
    assert.equal(typeof b.repair, 'string', `${b.id} needs a repair`);
    assert.ok(b.repair!.length > 10, `${b.id} repair too short`);
    assert.equal(b.repair!.includes('\n'), false, `${b.id} repair must be one action on one line`);
  }
  assert.equal(r.canPlan, false);
  assert.equal(r.canInvokeArcstack, false);
  assert.equal(r.canAdmitMaker, false);
});

test('items are grouped runtime, then state, then runner, then project', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const r = await runDoctor({
    repoRoot: sb.repo, stateDirResolver: refusing('x'), platform: 'win32', env: {},
    probes: { nodeVersion: () => 'v22.20.0', probeGit: async () => null, probeClaude: async () => null, probeArcstackVersion: async () => null, probeSh: async () => null },
  });
  const order = ['runtime', 'state', 'runner', 'project'];
  const ranks = r.items.map((i) => order.indexOf(i.stage));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  assert.equal(r.items[0]!.stage, 'runtime');
});

test('without a readable recipe the state check is skipped with a warning instead of a misleading block', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: GOOD_PROBES, platform: 'linux', env: { PATH: '' } });
  const state = r.items.find((i) => i.id === 'state-dir')!;
  assert.equal(state.status, 'warn');
  assert.equal(state.message, 'State directory not checked: it is project-scoped and the project recipe is not readable.');
});
