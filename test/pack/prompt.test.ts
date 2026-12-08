// How the Claude Code adapter renders a brief that carries a pack: the pack text verbatim, the older fields it supersedes left out, the rest kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRolePrompt } from '../../src/adapters/claude-code/index.ts';
import { invocation } from '../bridge/fixtures.ts';
import type { Invocation } from '../../src/bridge/index.ts';

const inv = invocation() as unknown as Invocation;
const PACK_TEXT = '# arcFactory slice pack\nrole: maker\nline with "quotes" and \\ backslash\n';

const brief = (over: Record<string, unknown> = {}): string => JSON.stringify({
  runId: 'r', sliceId: 'S1', attempt: 1, role: 'maker', goal: 'GOAL-TEXT', acceptance: ['ACC-TEXT'], workspaceDir: '/w', base: 'abc',
  pack: { schema: 'arcfactory.pack/1', role: 'maker', bytes: PACK_TEXT.length, budget: 16384, digest: 'd'.repeat(64), supersedes: ['goal', 'acceptance'], text: PACK_TEXT },
  ...over,
}, null, 2) + '\n';

test('a brief with a pack renders the pack text verbatim, not as an escaped JSON string', () => {
  const prompt = buildRolePrompt({ invocation: inv, brief: brief(), sessionId: 's' });
  assert.ok(prompt.includes(PACK_TEXT.trimEnd()));
  assert.ok(!prompt.includes('\\n'), 'no JSON-escaped newlines of the pack text');
});

test('fields the pack supersedes are left out of the prompt; fields it does not are kept', () => {
  const prompt = buildRolePrompt({ invocation: inv, brief: brief(), sessionId: 's' });
  assert.ok(!prompt.includes('GOAL-TEXT'));
  assert.ok(!prompt.includes('ACC-TEXT'));
  assert.ok(prompt.includes('"workspaceDir": "/w"'));
  assert.ok(!prompt.includes('"supersedes"'));
});

test('a brief without a pack (scripted, older, or another role) is rendered exactly as before', () => {
  const plain = JSON.stringify({ runId: 'r', goal: 'GOAL-TEXT' }, null, 2) + '\n';
  const prompt = buildRolePrompt({ invocation: inv, brief: plain, sessionId: 's' });
  assert.ok(prompt.includes('## Brief\n' + plain.trimEnd()));
});

test('a brief that is not JSON is passed through unchanged', () => {
  const prompt = buildRolePrompt({ invocation: inv, brief: 'free text brief\n', sessionId: 's' });
  assert.ok(prompt.includes('## Brief\nfree text brief'));
});

test('a malformed pack field never drops the brief: the whole brief is rendered as before', () => {
  const odd = JSON.stringify({ goal: 'GOAL-TEXT', pack: { text: 42 } });
  const prompt = buildRolePrompt({ invocation: inv, brief: odd, sessionId: 's' });
  assert.ok(prompt.includes('GOAL-TEXT'));
});
