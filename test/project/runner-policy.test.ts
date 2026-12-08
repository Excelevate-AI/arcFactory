import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePolicy } from '../../src/project/index.ts';

const base = { projectId: 'p', arcstackVersion: '1.0.0' };

test('the role runner is optional: absent stays absent', () => {
  const r = validatePolicy(base);
  assert.ok(r.ok);
  assert.equal('runner' in r.value, false);
});

test('a configured role runner is an executable plus args, with an optional timeout', () => {
  const r = validatePolicy({ ...base, runner: { command: 'node', args: ['tools/role-runner.mjs'], timeoutMs: 600000 } });
  assert.ok(r.ok);
  assert.deepEqual(r.value.runner, { command: 'node', args: ['tools/role-runner.mjs'], timeoutMs: 600000 });
  const bare = validatePolicy({ ...base, runner: { command: 'node' } });
  assert.ok(bare.ok);
  assert.deepEqual(bare.value.runner, { command: 'node', args: [] });
});

test('a runner that looks like a shell string, has unknown keys or bad types is refused with the field named', () => {
  const errors = (runner: unknown) => { const r = validatePolicy({ ...base, runner }); return r.ok ? [] : r.errors; };
  assert.deepEqual(errors({ command: 'node tools/x.mjs && rm -rf /' }), [
    'runner.command: "node tools/x.mjs && rm -rf /" looks like a shell string; give the executable in command and its arguments in args',
  ]);
  assert.deepEqual(errors({ command: 'node', shell: true }), ['runner.shell: unknown key']);
  assert.deepEqual(errors({ args: [] }), ['runner.command: required, an executable name or path']);
  assert.deepEqual(errors({ command: 'node', timeoutMs: 0 }), ['runner.timeoutMs: must be a positive integer (milliseconds)']);
  assert.deepEqual(errors('node'), ['runner: must be an object']);
});
