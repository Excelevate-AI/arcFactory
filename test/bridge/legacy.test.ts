import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateLegacyIdentifiers, invokeRole, scriptedRunner, validateInvocation } from '../../src/bridge/index.ts';
import type { Invocation } from '../../src/bridge/index.ts';
import { invocation, resultFor } from './fixtures.ts';

test('maps estack command, skill name, paths and slash command to arcstack', () => {
  const { value, migrated } = migrateLegacyIdentifiers({
    command: 'estack',
    skill: 'estack:factory',
    path: '.estack/runs/log.jsonl',
    slash: '/estack factory',
    nested: { list: ['plugins/estack/skill.md', 'unrelated'] },
    count: 3,
  });
  assert.deepEqual(value, {
    command: 'arcstack',
    skill: 'arcstack:factory',
    path: '.arcstack/runs/log.jsonl',
    slash: '/arcstack factory',
    nested: { list: ['plugins/arcstack/skill.md', 'unrelated'] },
    count: 3,
  });
  assert.equal(migrated.length, 5);
  assert.ok(migrated.some((m) => m.includes('$.path')));
});

test('does not touch identifiers that merely contain the letters, nor already-new names', () => {
  const input = { a: 'bestack', b: 'estacks', c: '.arcstack/log', d: 'arcstack' };
  const { value, migrated } = migrateLegacyIdentifiers(input);
  assert.deepEqual(value, input);
  assert.deepEqual(migrated, []);
});

test('does not mutate its input', () => {
  const input = { p: '.estack/x' };
  migrateLegacyIdentifiers(input);
  assert.deepEqual(input, { p: '.estack/x' });
});

function inv(): Invocation {
  const r = validateInvocation(invocation());
  if (!r.ok) throw new Error('fixture');
  return r.value;
}

test('invokeRole accepts a legacy-named result only when acceptLegacy is set, and reports what migrated', async () => {
  const i = inv();
  const legacy = resultFor(i, {
    arcstackVersion: 'estack-1.4.0',
    artifacts: [{ kind: 'log', path: '.estack/run.json', digest: 'f'.repeat(64) }],
  });
  const runner = scriptedRunner(() => legacy);
  const strict = await invokeRole(runner, i, { pinnedVersion: 'arcstack-1.4.0' });
  assert.equal(!strict.ok && strict.blocked.kind, 'unsupported_version');

  const lenient = await invokeRole(runner, i, { pinnedVersion: 'arcstack-1.4.0', acceptLegacy: true });
  assert.equal(lenient.ok, true);
  assert.equal(lenient.ok && lenient.result.artifacts[0]?.path, '.arcstack/run.json');
  assert.equal(lenient.ok && lenient.migrated.length, 2);
});
