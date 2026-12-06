import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCheck, refuseUnconfigured, isConfiguredCommand, runRequiredChecks, planReceipts } from '../../src/checks/index.ts';
import type { CheckDefinition, ProjectPolicy } from '../../src/domain/types.ts';
import { HEAD, fixedClock, nodeCheck, tempDir } from './helpers.ts';

const unit: CheckDefinition = { id: 'unit', kind: 'test', command: 'npm', args: ['test'], timeoutMs: 1000, required: true };
const lint: CheckDefinition = { id: 'lint', kind: 'lint', command: 'npm', args: ['run', 'lint'], timeoutMs: 1000, required: false };
const policy = { projectId: 'p', checks: [unit, lint] } as ProjectPolicy;

test('resolveCheck returns the owner-configured definition or a clear error', () => {
  const r = resolveCheck(policy, 'unit');
  assert.ok(r.ok && r.value === unit);
  const miss = resolveCheck(policy, 'nope');
  assert.ok(!miss.ok);
  assert.match(miss.errors[0]!, /nope/);
});

test('a model-suggested command matching a configured definition exactly is accepted', () => {
  assert.equal(isConfiguredCommand('npm', ['test'], policy), true);
  const r = refuseUnconfigured('npm', ['test'], policy);
  assert.ok(r.ok && r.value.id === 'unit');
});

test('any deviation from a configured definition is refused with an approval offer', () => {
  for (const [cmd, args] of [['npm', ['test', '--', '--bail']], ['npm', []], ['sh', ['-c', 'npm test']], ['rm', ['-rf', '.']], ['npm', ['run', 'lint', 'x']]] as const) {
    assert.equal(isConfiguredCommand(cmd, [...args], policy), false);
    const r = refuseUnconfigured(cmd, [...args], policy);
    assert.ok(!r.ok);
    assert.match(r.errors[0]!, /not an owner-configured check/);
    assert.match(r.errors[0]!, /owner approval/);
    assert.ok(r.errors[0]!.includes(cmd));
  }
});

test('planReceipts lists every definition as planned, required flag preserved', () => {
  assert.deepEqual(planReceipts([unit, lint]), [
    { checkId: 'unit', state: 'planned', required: true },
    { checkId: 'lint', state: 'planned', required: false },
  ]);
});

test('runRequiredChecks runs every required check even after a failure, and skips optional ones', async () => {
  const t = tempDir();
  try {
    const defs = [
      nodeCheck('a', 'process.exit(1)'),
      nodeCheck('opt', 'process.exit(0)', { required: false }),
      nodeCheck('b', 'console.log("ran b")'),
    ];
    const rs = await runRequiredChecks(defs, { cwd: t.dir, candidateHead: HEAD, clock: fixedClock(), runId: 'r' });
    assert.deepEqual(rs.map((r) => [r.checkId, r.state]), [['a', 'fail'], ['b', 'pass']]);
  } finally { t.cleanup(); }
});
