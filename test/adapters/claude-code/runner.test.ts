import { test, afterEach } from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { invokeRole } from '../../../src/bridge/index.ts';
import { claudeCodeRunner } from '../../../src/adapters/claude-code/index.ts';
import { makeRig, PINNED } from './helpers.ts';
import type { Rig } from './helpers.ts';

let rig: Rig;
afterEach(() => rig?.cleanup());

// SIMULATED: every test here uses the fake `claude` in test/fixtures/fake-claude. No model is called.

test('simulated: a planner call returns a validated BridgeResult and runs in the brief workspace, not the process cwd', async () => {
  rig = makeRig();
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command, baseRepoRoot: rig.baseRepo });
  const out = await invokeRole(runner, rig.invocation('planner'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.ok && out.result.route, { job: 'fix', size: 'spike' });
  const [call] = rig.fake.roleCalls();
  assert.equal(call?.cwd, rig.workspace);
});

test('simulated: contextId is the session id the CLI reported, not whatever the model wrote', async () => {
  rig = makeRig({ default: { sessionId: 'cli-reported-session', result: { contextId: 'model-made-this-up' } } });
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command });
  const out = await invokeRole(runner, rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(out.ok && out.result.contextId, 'cli-reported-session');
});

test('simulated: with no reported session id, contextId is the fresh uuid passed to --session-id', async () => {
  rig = makeRig({ default: { noSessionId: true } });
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command });
  const out = await invokeRole(runner, rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const argv = rig.fake.roleCalls()[0]!.argv;
  const passed = argv[argv.indexOf('--session-id') + 1];
  assert.match(passed ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(out.ok && out.result.contextId, passed);
});

const blockedKind = (o: Awaited<ReturnType<typeof invokeRole>>) => (o.ok ? 'ok' : o.blocked.kind);

test('simulated: prose with no JSON is blocked as malformed, never parsed', async () => {
  rig = makeRig({ default: { body: 'prose' } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'malformed');
});

test('simulated: truncated JSON is blocked as malformed', async () => {
  rig = makeRig({ default: { body: 'malformed' } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'malformed');
});

test('simulated: a single JSON object wrapped in prose is extracted, then validated like any other', async () => {
  rig = makeRig({ default: { body: 'wrapped' } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(out.ok, true);
  // ... and a wrapped object that fails validation is still blocked: extraction never repairs anything.
  rig.fake.configure({ default: { body: 'wrapped', result: { status: 'green' } } });
  const bad = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(bad), 'malformed');
});

test('simulated: two JSON objects in one answer are ambiguous and blocked, not guessed between', async () => {
  rig = makeRig({ default: { body: 'two-objects' } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'malformed');
});

test('simulated: a result that echoes another invocation id is blocked as an identity mismatch', async () => {
  rig = makeRig({ default: { result: { invocationId: 'someone-elses' } } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'identity_mismatch');
});

test('simulated: a nonzero exit is blocked as runner_error and names the exit code and stderr', async () => {
  rig = makeRig({ default: { exitCode: 3, stderr: 'authentication required' } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('maker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'runner_error');
  assert.match(!out.ok ? out.blocked.reason : '', /exit code 3: authentication required/);
});

test('simulated: the CLI reporting is_error is blocked even when it exited 0', async () => {
  rig = makeRig({ default: { isError: true, body: 'literal', literal: 'Credit balance is too low' } });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('maker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'runner_error');
  assert.match(!out.ok ? out.blocked.reason : '', /Credit balance is too low/);
});

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

test('simulated: argv is non-interactive, fresh, tool-limited and permission-bounded, and carries the result schema', async () => {
  rig = makeRig();
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command, permissionMode: 'acceptEdits' });
  await invokeRole(runner, rig.invocation('maker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const argv = rig.fake.roleCalls()[0]!.argv;
  assert.ok(argv.includes('-p'));
  assert.equal(flagValue(argv, '--output-format'), 'json');
  assert.equal(flagValue(argv, '--allowedTools'), 'Read,Grep,Glob,Edit,Write,Bash');
  assert.equal(flagValue(argv, '--tools'), 'Read,Grep,Glob,Edit,Write,Bash');
  assert.equal(flagValue(argv, '--permission-mode'), 'acceptEdits');
  assert.equal(flagValue(argv, '--permission-prompts'), 'none');
  assert.ok(argv.includes('--no-session-persistence'));
  if (process.platform === 'win32') {
    // The fake claude is a .cmd shim here, and a shim cannot carry the schema's quotes: it is left out, and reported.
    assert.ok(!argv.includes('--json-schema'));
  } else {
    const schema = JSON.parse(flagValue(argv, '--json-schema')!) as { properties: Record<string, { const?: string }>; required: string[] };
    assert.equal(schema.properties['role']?.const, 'maker');
    assert.ok(schema.properties['candidateHead']);
    assert.ok(schema.required.includes('invocationId'));
  }
  for (const banned of ['-c', '--continue', '-r', '--resume', '--fork-session', '--dangerously-skip-permissions', '--bypass-permissions']) {
    assert.ok(!argv.includes(banned), `${banned} must never be passed`);
  }
});

test('simulated: a checker is limited to the read-only tools its invocation allows', async () => {
  rig = makeRig();
  await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const argv = rig.fake.roleCalls()[0]!.argv;
  assert.equal(flagValue(argv, '--allowedTools'), 'Read,Grep,Glob');
  assert.equal(flagValue(argv, '--tools'), 'Read,Grep,Glob');
  assert.equal(flagValue(argv, '--permission-mode'), 'dontAsk');
});

test('simulated: tool rules with specifiers are allowed as written, but --tools lists only the tool names', async () => {
  rig = makeRig();
  const inv = rig.invocation('maker', { allowedTools: ['Read', 'Bash(git status)', 'Edit'] });
  await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), inv, { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const argv = rig.fake.roleCalls()[0]!.argv;
  assert.equal(flagValue(argv, '--allowedTools'), 'Read,Bash(git status),Edit');
  assert.equal(flagValue(argv, '--tools'), 'Read,Bash,Edit');
});

test('simulated: an invocation that allows no tools gets no tools at all', async () => {
  rig = makeRig();
  await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('planner', { allowedTools: [] }), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const argv = rig.fake.roleCalls()[0]!.argv;
  assert.equal(flagValue(argv, '--tools'), '');
  assert.ok(!argv.includes('--allowedTools'));
});

test('simulated: owner-supplied options become flags: plugin dir, max turns, budget, extra args', async () => {
  rig = makeRig();
  const runner = claudeCodeRunner({
    claudeCommand: rig.fake.command, plugin: { dir: rig.root }, maxTurns: 7, maxBudgetUsd: 1.5, extraArgs: ['--model', 'sonnet'],
  });
  await invokeRole(runner, rig.invocation('planner'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const argv = rig.fake.roleCalls()[0]!.argv;
  assert.equal(flagValue(argv, '--plugin-dir'), rig.root);
  assert.equal(flagValue(argv, '--max-turns'), '7');
  assert.equal(flagValue(argv, '--max-budget-usd'), '1.5');
  assert.equal(flagValue(argv, '--model'), 'sonnet');
});

test('simulated: restricted: true adds --restricted (file tools confined to the working directory); it is off by default', async () => {
  rig = makeRig();
  await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command, restricted: true }), rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const [plain, restricted] = rig.fake.roleCalls().map((c) => c.argv);
  assert.ok(!plain!.includes('--restricted'));
  assert.ok(restricted!.includes('--restricted'));
  assert.ok(!restricted!.includes('--add-dir'), 'extra directories are never added: they widen access');
});

test('simulated: the role prompt on stdin carries role, stage, input revision, brief, invocation id and the result schema', async () => {
  rig = makeRig();
  const inv = rig.invocation('checker', {}, { goal: 'Make the greeting polite (fictional)' });
  await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command, arcstackCommand: '/arcstack-owner-supplied-command' }), inv, { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const prompt = rig.fake.roleCalls()[0]!.stdin!;
  assert.ok(prompt.startsWith('/arcstack-owner-supplied-command\n'));
  for (const needle of [`Invocation id: ${inv.invocationId}`, 'Role: checker', 'Stage: review', `Input revision: ${'b'.repeat(40)}`,
    'Make the greeting polite (fictional)', `"${PINNED}"`, '"additionalProperties": false', 'ONE JSON document']) {
    assert.ok(prompt.includes(needle), `prompt lacks: ${needle}`);
  }
  assert.ok(!prompt.includes('candidateHead'), 'a checker prompt must not offer a maker field');
});

test('simulated: the role gets a scrubbed environment: no git or cloud credentials, no tokens, the basics kept, git transport off', async () => {
  rig = makeRig();
  const baseEnv = {
    PATH: process.env['PATH'] ?? '', HOME: '/home/owner', USERPROFILE: 'C:\\Users\\owner', APPDATA: 'C:\\Users\\owner\\AppData\\Roaming', SystemRoot: 'C:\\Windows',
    ANTHROPIC_API_KEY: 'model-credential-the-cli-needs', CLAUDE_CODE_USE_BEDROCK: '1',
    GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'ghp_y', NPM_TOKEN: 'npm_x', NODE_AUTH_TOKEN: 'n', AWS_ACCESS_KEY_ID: 'AKIAX', AWS_SECRET_ACCESS_KEY: 's', AWS_PROFILE: 'p',
    GIT_ASKPASS: '/bin/askpass', GIT_CONFIG_GLOBAL: '/home/owner/.gitconfig', GIT_SSH_COMMAND: 'ssh -i /home/owner/.ssh/id', SSH_AUTH_SOCK: '/tmp/agent',
    DB_PASSWORD: 'pw', MY_APP_SECRET: 'x', GOOGLE_APPLICATION_CREDENTIALS: '/k.json', HARMLESS: 'kept', LANG: 'C.UTF-8',
  };
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command, baseEnv, env: { OWNER_CHOSE: 'yes', AWS_PROFILE: 'bedrock-on-purpose' } });
  await invokeRole(runner, rig.invocation('maker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const env = rig.fake.roleCalls()[0]!.env;
  for (const dropped of ['GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'GIT_ASKPASS', 'GIT_CONFIG_GLOBAL', 'SSH_AUTH_SOCK', 'DB_PASSWORD', 'MY_APP_SECRET', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    assert.equal(env[dropped], undefined, `${dropped} must not reach the role`);
  }
  for (const kept of ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'SystemRoot', 'HARMLESS', 'LANG']) assert.ok(env[kept] !== undefined, `${kept} is kept`);
  assert.equal(env['ANTHROPIC_API_KEY'], 'model-credential-the-cli-needs');
  assert.equal(env['CLAUDE_CODE_USE_BEDROCK'], '1');
  assert.equal(env['GIT_ALLOW_PROTOCOL'], 'none');
  assert.equal(env['GIT_SSH_COMMAND'], 'false');
  assert.equal(env['GIT_TERMINAL_PROMPT'], '0');
  assert.equal(env['OWNER_CHOSE'], 'yes');
  assert.equal(env['AWS_PROFILE'], 'bedrock-on-purpose', 'an owner override is explicit and wins over the scrub');
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
const readPid = (rig: Rig, name: string) => Number(readFileSync(join(rig.fake.home, name), 'utf8'));
// The kill is an asynchronous `taskkill` on Windows and a loaded CI runner can take several seconds to finish it; the test is about whether the tree dies, not how fast.
async function gone(pid: number, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); }
  return !alive(pid);
}

test('simulated: a hung claude is killed with its child processes when the timeout expires, and the call is blocked as timeout', async () => {
  rig = makeRig({ default: { hang: true, grandchild: true } });
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command, timeoutMs: 1500 });
  const out = await invokeRole(runner, rig.invocation('maker'), { pinnedVersion: PINNED });
  assert.equal(blockedKind(out), 'timeout');
  assert.equal(await gone(readPid(rig, 'hanging.pid')), true, 'claude itself is gone');
  assert.equal(await gone(readPid(rig, 'grandchild.pid')), true, 'its child process is gone too');
});

test('simulated: the controller aborting the call stops claude and its children', async () => {
  rig = makeRig({ default: { hang: true, grandchild: true } });
  const stop = new AbortController();
  const pending = invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), rig.invocation('maker'), { pinnedVersion: PINNED, signal: stop.signal });
  const until = Date.now() + 10_000;
  while (!existsSync(join(rig.fake.home, 'grandchild.pid')) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  stop.abort();
  assert.equal(blockedKind(await pending), 'timeout');
  assert.equal(await gone(readPid(rig, 'hanging.pid')), true);
  assert.equal(await gone(readPid(rig, 'grandchild.pid')), true);
});

test('simulated: a brief whose workspace is the base repository is refused and claude is never started', async () => {
  rig = makeRig();
  const inv = rig.invocation('maker', {}, { workspaceDir: rig.baseRepo });
  const out = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command, baseRepoRoot: rig.baseRepo }), inv, { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(out), 'runner_error');
  assert.match(!out.ok ? out.blocked.reason : '', /base repository/);
  assert.equal(rig.fake.calls().length, 0);
});

test('simulated: a brief that does not name an existing workspace, or that was altered after its digest was taken, never starts claude', async () => {
  rig = makeRig();
  const none = rig.invocation('maker', {}, { workspaceDir: join(rig.root, 'does-not-exist') });
  const o1 = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), none, { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(o1), 'runner_error');
  const tampered = rig.invocation('maker');
  writeFileSync(tampered.briefRef.path, '{"workspaceDir": "' + rig.baseRepo.replaceAll('\\', '\\\\') + '"}');
  const o2 = await invokeRole(claudeCodeRunner({ claudeCommand: rig.fake.command }), tampered, { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(blockedKind(o2), 'runner_error');
  assert.match(!o2.ok ? o2.blocked.reason : '', /digest/);
  assert.equal(rig.fake.calls().length, 0);
});

test('simulated: every call starts a fresh session: a checker never shares a session id with the maker before it', async () => {
  rig = makeRig();
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command });
  const maker = await invokeRole(runner, rig.invocation('maker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  const checker = await invokeRole(runner, rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.ok(maker.ok && checker.ok);
  assert.notEqual(maker.ok && maker.result.contextId, checker.ok && checker.result.contextId);
  const [a, b] = rig.fake.roleCalls().map((c) => flagValue(c.argv, '--session-id'));
  assert.ok(a && b && a !== b);
});

test('simulated: onCall reports what was observed: argv (schema abbreviated), cwd, exit code, duration, session ids', async () => {
  rig = makeRig({ default: { sessionId: 'reported-1' } });
  const seen: Array<Parameters<NonNullable<Parameters<typeof claudeCodeRunner>[0]>['onCall'] & object>[0]> = [];
  const runner = claudeCodeRunner({ claudeCommand: rig.fake.command, onCall: (c) => seen.push(c) });
  await invokeRole(runner, rig.invocation('checker'), { pinnedVersion: PINNED, timeoutMs: 20_000 });
  assert.equal(seen.length, 1);
  const c = seen[0]!;
  assert.equal(c.role, 'checker');
  assert.equal(c.invocationId, 'inv-1');
  assert.equal(c.cwd, rig.workspace);
  assert.equal(c.exitCode, 0);
  assert.equal(c.outcome, 'exited');
  assert.equal(c.reportedSessionId, 'reported-1');
  assert.ok(c.durationMs >= 0);
  if (process.platform === 'win32') {
    assert.equal(c.jsonSchemaOmitted, true);
  } else {
    assert.equal(c.jsonSchemaOmitted, false);
    assert.match(c.argv[c.argv.indexOf('--json-schema') + 1] ?? '', /^<json schema, \d+ bytes>$/);
  }
  assert.ok(c.argv.includes('--allowedTools'));
});
