import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeChecks, validateProposal } from '../../src/adopt/propose.ts';
import type { RawCandidate } from '../../src/adopt/detect.ts';
import { validatePolicy } from '../../src/project/index.ts';
import type { GuardMatch } from '../../src/adopt/guards.ts';

const raw = (over: Partial<RawCandidate> = {}): RawCandidate => ({ ecosystem: 'node', kind: 'test', command: 'npm', args: ['test'], source: 'package.json:scripts.test', confidence: 'high', ...over });

test('ids are <ecosystem>-<kind>; required follows confidence; every proposal passes the recipe validator', () => {
  const r = proposeChecks([raw(), raw({ kind: 'lint', args: ['run', 'lint'], confidence: 'low', source: 'package.json:scripts.lint' })], []);
  assert.deepEqual(r.checks.map((c) => [c.id, c.required, c.timeoutMs]), [['node-test', true, 600_000], ['node-lint', false, 300_000]]);
  const policy = validatePolicy({ projectId: 'p', arcstackVersion: '1.2.3', checks: r.checks.map(({ id, kind, command, args, timeoutMs, required }) => ({ id, kind, command, args, timeoutMs, required })) });
  assert.equal(policy.ok, true);
});

test('a command that is a shell string is rejected by the recipe validator, not proposed', () => {
  const r = proposeChecks([raw({ command: 'npm test && curl http://x.example', args: [] }), raw({ command: 'npm test', args: [] }), raw({ command: 'sh -c "x"', args: [] })], []);
  assert.deepEqual(r.checks, []);
  assert.equal(r.rejected.length, 3);
  assert.match(r.rejected[0]!.reason, /shell string/);
});

test('an argument cmd.exe would interpret is rejected, because npm/pnpm/yarn run through a .cmd shim on Windows', () => {
  for (const bad of ['a&b', 'a|b', 'a%PATH%', 'a^b', 'a"b', 'a!b']) {
    const r = proposeChecks([raw({ args: ['run', bad] })], []);
    assert.deepEqual(r.checks, [], bad);
    assert.match(r.rejected[0]!.reason, /cmd\.exe/, bad);
  }
  assert.equal(validateProposal('npm', ['run', 'lint:ci']).ok, true);
  assert.equal(validateProposal('python3', ['-m', 'pytest']).ok, true);
});

test('the same command from two ecosystems or sources keeps distinct ids; identical ids get a numeric suffix', () => {
  const r = proposeChecks([raw(), raw({ args: ['run', 'test:e2e'], confidence: 'low' }), raw({ ecosystem: 'make', command: 'make', args: ['test'], source: 'Makefile:1' })], []);
  assert.deepEqual(r.checks.map((c) => c.id), ['node-test', 'node-test-2', 'make-test']);
});

test('guard candidates attach to the best test check, skipping what the default guard already covers', () => {
  const guards: GuardMatch[] = [
    { path: 'src/auth/', category: 'auth', reason: 'r', alreadyGuarded: false, gates: [] },
    { path: '.github/workflows/', category: 'ci', reason: 'r', alreadyGuarded: true, gates: [] },
    { path: 'package-lock.json', category: 'dependencies', reason: 'r', alreadyGuarded: false, gates: [] },
  ];
  const r = proposeChecks([raw({ kind: 'lint', args: ['run', 'lint'] }), raw({ confidence: 'medium' }), raw({ args: ['run', 'unit'], source: 'x', confidence: 'low' })], guards);
  assert.equal(r.guardAttachedTo, 'node-test');
  assert.deepEqual(r.checks.find((c) => c.id === 'node-test')!.guardPaths, ['src/auth/', 'package-lock.json']);
  assert.equal(r.checks.filter((c) => c.guardPaths).length, 1);
});

test('without a test check the guard candidates stay unattached and the result says so', () => {
  const r = proposeChecks([raw({ kind: 'lint', args: ['run', 'lint'] })], [{ path: 'src/auth/', category: 'auth', reason: 'r', alreadyGuarded: false, gates: [] }]);
  assert.equal(r.guardAttachedTo, null);
  assert.equal(r.checks[0]!.guardPaths, undefined);
});
