import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeExtraArgs, planClaudeArgs } from '../../../src/adapters/claude-code/index.ts';
import { validateInvocation } from '../../../src/bridge/index.ts';
import { invocation } from '../../bridge/fixtures.ts';

function inv() {
  const r = validateInvocation(invocation({ role: 'checker', stage: 'review', allowedTools: ['Read', 'Grep'] }));
  if (!r.ok) throw new Error('fixture');
  return r.value;
}

const WIN_SHIM = 'C:\\Users\\r\\AppData\\Roaming\\npm\\claude.cmd';
const winCtx = (exists: (p: string) => boolean) => ({ platform: 'win32', env: { PATH: 'C:\\Users\\r\\AppData\\Roaming\\npm', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, exists });

test('simulated platform: through a Windows claude.cmd shim --json-schema cannot be carried (quotes), so it is omitted and reported', () => {
  const planned = planClaudeArgs('claude', inv(), 'sid', {}, winCtx((p) => p === WIN_SHIM));
  assert.equal(planned.jsonSchemaOmitted, true);
  assert.ok(!planned.args.includes('--json-schema'));
  assert.ok(planned.args.includes('--output-format'), 'the rest of the command line is unchanged');
});

test('simulated platform: a native claude.exe on Windows, and any POSIX claude, keep --json-schema', () => {
  const exe = planClaudeArgs('claude', inv(), 'sid', {}, winCtx((p) => p === 'C:\\Users\\r\\AppData\\Roaming\\npm\\claude.exe'));
  assert.equal(exe.jsonSchemaOmitted, false);
  assert.ok(exe.args.includes('--json-schema'));
  const posix = planClaudeArgs('claude', inv(), 'sid', {}, { platform: 'linux', env: {} });
  assert.equal(posix.jsonSchemaOmitted, false);
});

test('extraArgs that would resume or share a session, lift the permission ceiling, or override an adapter flag are refused up front', () => {
  for (const bad of [['--resume'], ['-c'], ['--continue'], ['--fork-session'], ['--dangerously-skip-permissions'], ['--permission-mode=bypassPermissions'], ['--allowedTools', 'Bash'], ['--session-id', 'x']]) {
    assert.throws(() => assertSafeExtraArgs(bad), TypeError, bad.join(' '));
  }
  assert.doesNotThrow(() => assertSafeExtraArgs(['--model', 'sonnet', '--effort', 'low']));
});

test('a permission mode that skips permission checks is not a mode the adapter will run in', async () => {
  const { claudeCodeRunner } = await import('../../../src/adapters/claude-code/index.ts');
  assert.throws(() => claudeCodeRunner({ permissionMode: 'bypassPermissions' as never }), /permissionMode/);
  assert.throws(() => claudeCodeRunner({ maxTurns: 0 }), /maxTurns/);
});
