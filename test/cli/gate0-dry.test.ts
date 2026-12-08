import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeGate0Harness } from './gate0-helpers.ts';
import type { Gate0Harness } from './gate0-helpers.ts';

let h: Gate0Harness;
afterEach(() => h?.cleanup());

// SIMULATED: the `claude` in these tests is the fake in test/fixtures/fake-claude. Dry mode must make no role call.

const OWNER = ['--arcstack-version', '1.2.3'];

test('simulated: gate0 dry run reports the claude version and every flag the adapter needs as CONFIRMED, and makes no role call', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3 enabled\n' });
  const r = await h.run('gate0', ...OWNER);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^ARCFACTORY GATE 0 CHECKLIST \(dry run\)$/m);
  assert.match(r.out, /^No model call was made\./m);
  assert.match(r.out, /^\[ok\] claude: claude --version printed "2\.1\.337 \(Claude Code\)"$/m);
  for (const flag of ['--print', '--output-format', '--json-schema', '--allowedTools', '--tools', '--permission-mode', '--permission-prompts', '--session-id', '--no-session-persistence']) {
    assert.match(r.out, new RegExp(`^\\[ok\\] flag ${flag}: CONFIRMED in "claude --help"$`, 'm'), flag);
  }
  assert.deepEqual(h.fake.roleCalls(), []);
});

test('simulated: a flag missing from claude --help is MISSING, blocks, and gets exactly one repair', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n', helpWithout: ['--json-schema'] });
  const r = await h.run('gate0', ...OWNER);
  assert.equal(r.code, 1);
  assert.match(r.out, /^\[blocked\] flag --json-schema: MISSING from "claude --help"$/m);
  assert.match(r.out, /^  repair: Update Claude Code to a version whose --help lists --json-schema/m);
  assert.match(r.err, /^error: gate0 found a blocked prerequisite: flag --json-schema$/m);
  assert.match(r.err, /^stage: gate0$/m);
  assert.match(r.err, /^work changed: no$/m);
});

test('simulated: --max-turns is unconfirmed by this claude --help: unknown unless you ask for it, blocked if you do', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n', helpWithout: ['--max-turns'] });
  const plain = await h.run('gate0', ...OWNER);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /^\[unknown\] flag --max-turns: MISSING from "claude --help"; unused unless you pass --max-turns$/m);
  const asked = await h.run('gate0', ...OWNER, '--max-turns', '5');
  assert.equal(asked.code, 1);
  assert.match(asked.out, /^\[blocked\] flag --max-turns: MISSING from "claude --help"$/m);
});

test('simulated: the real help lists no --max-turns, so the unconfirmed flag is reported unknown against the captured 2.1.337 help text', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n' });
  const r = await h.run('gate0', ...OWNER);
  assert.match(r.out, /^\[unknown\] flag --max-turns: MISSING/m);
  assert.match(r.out, /^\[ok\] flag --max-budget-usd: CONFIRMED/m);
});

test('simulated: no claude on the machine is one blocker with its repair, and flags are not checked', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n' });
  const r = await h.run('gate0', ...OWNER, '--claude-command', '/definitely/not/installed/claude');
  assert.equal(r.code, 1);
  assert.match(r.out, /^\[blocked\] claude: .*did not run/m);
  assert.match(r.out, /^\[unknown\] flags: Flags not checked because claude did not run\.$/m);
  assert.match(r.err, /^next: Install Claude Code/m);
});

test('simulated: the arcStack pin is the owner\'s; without one there is a blocker, and the project recipe can supply it', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n' });
  const none = await h.run('gate0');
  assert.equal(none.code, 1);
  assert.match(none.out, /^\[blocked\] arcstack-pin: No arcStack version is pinned\./m);
  assert.match(none.out, /^  repair: Pass the version the owner pinned: arcfactory gate0 --arcstack-version <version>/m);
  h.write('.arcfactory/project.json', JSON.stringify({ projectId: 'p', arcstackVersion: '1.2.3', checks: [] }));
  const fromRecipe = await h.run('gate0');
  assert.match(fromRecipe.out, /^\[ok\] arcstack-pin: arcStack pinned to 1\.2\.3 \(\.arcfactory\/project\.json\)\.$/m);
});

test('simulated: an installed plugin must match the pin; absent or different is blocked', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.4\n' });
  const diff = await h.run('gate0', ...OWNER);
  assert.match(diff.out, /^\[blocked\] arcstack-plugin: arcStack 1\.2\.4 is installed but the pin is 1\.2\.3\.$/m);
  h.fake.configure({ pluginList: 'No plugins installed\n' });
  const none = await h.run('gate0', ...OWNER);
  assert.match(none.out, /^\[blocked\] arcstack-plugin: No arcStack plugin was found by "claude plugin list"\.$/m);
  h.fake.configure({ pluginList: 'arcstack 1.2.3\n' });
  const same = await h.run('gate0', ...OWNER);
  assert.match(same.out, /^\[ok\] arcstack-plugin: arcStack 1\.2\.3 is installed and matches the pin\.$/m);
});

test('simulated: facts only the owner has stay unknown and say who resolves them', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n' });
  const r = await h.run('gate0', ...OWNER);
  assert.match(r.out, /^\[unknown\] arcstack-command: No command for starting an arcStack role non-interactively was supplied/m);
  assert.match(r.out, /^\[unknown\] prompt-on-stdin: Whether -p reads the role prompt from stdin is not stated by "claude --help"; only a live run can show it\.$/m);
  const given = await h.run('gate0', ...OWNER, '--arcstack-command', '/owner-says-this');
  assert.match(given.out, /^\[ok\] arcstack-command: Owner-supplied role start text: "\/owner-says-this"$/m);
});

test('simulated: a plugin directory that does not exist is a blocker; one that does cannot verify the pin and stays unknown', async () => {
  h = makeGate0Harness({});
  const missing = await h.run('gate0', ...OWNER, '--plugin-dir', `${h.repo.root}/nope`);
  assert.match(missing.out, /^\[blocked\] arcstack-plugin: Plugin directory .*nope does not exist\.$/m);
  const there = await h.run('gate0', ...OWNER, '--plugin-dir', h.repo.root);
  assert.match(there.out, /^\[unknown\] arcstack-plugin: Plugin directory .* its version is not read, so the pin is the owner's claim\.$/m);
});

test('simulated: git, worktree and sh are checked for real', async () => {
  h = makeGate0Harness({ pluginList: 'arcstack 1.2.3\n' });
  const r = await h.run('gate0', ...OWNER);
  assert.match(r.out, /^\[ok\] git: Git \d+\.\d+/m);
  assert.match(r.out, /^\[ok\] git-worktree: "git worktree" is available\.$/m);
  assert.match(r.out, /^\[ok\] sh: sh found at /m);
});

test('gate0 is in the command list and has its own --help', async () => {
  h = makeGate0Harness({});
  const top = await h.run('--help');
  assert.match(top.out, /^  gate0 \[--live --yes-risk\]/m);
  const own = await h.run('gate0', '--help');
  assert.match(own.out, /^usage: arcfactory gate0 /);
  assert.match(own.out, /It WILL call the model/);
  assert.deepEqual(h.fake.calls(), []);
});

test('simulated: a bad option is a usage error (exit 3) and runs nothing', async () => {
  h = makeGate0Harness({});
  assert.equal((await h.run('gate0', '--permission-mode', 'bypassPermissions')).code, 3);
  assert.equal((await h.run('gate0', '--max-turns', 'lots')).code, 3);
  assert.equal((await h.run('gate0', '--yes-risk')).code, 3);
  assert.deepEqual(h.fake.calls(), []);
});
