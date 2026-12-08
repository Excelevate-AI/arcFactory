import type { PackInputs, PackRole } from '../../src/pack/index.ts';

export const BASE = 'a'.repeat(40);
export const HEAD = 'b'.repeat(40);

/** A small, ordinary slice. `over` replaces whole top-level parts. */
export function inputs(over: Partial<PackInputs> = {}): PackInputs {
  return {
    slice: { id: 'S2', title: 'Excerpt search', goal: 'Return excerpts only for documents the user may read.', owner: 'richard', dependsOn: ['S1'], allowedPaths: ['src/search/', 'test/search/'], allowedData: [] },
    acceptance: [
      { id: 'AC-1', text: 'A permitted user receives the excerpt.', checkIds: ['unit'] },
      { id: 'AC-2', text: 'A user from another team receives no excerpt.', checkIds: ['unit', 'lint'] },
    ],
    constraints: ['Keep the public function names.', 'No new dependencies.'],
    checks: [
      { id: 'unit', kind: 'test', command: 'node', args: ['--test', 'test/search/'], timeoutMs: 60000, required: true },
      { id: 'lint', kind: 'lint', command: 'node', args: ['scripts/lint.mjs'], timeoutMs: 30000, required: false },
    ],
    risk: { size: 'feature', gates: ['security_review'] },
    checkFiles: ['scripts/lint.mjs', 'test/search'],
    context: {
      dependencyOutcomes: [{ id: 'S1', title: 'Document store', label: 'ready_for_owner_review', head: 'c'.repeat(40), changedPaths: ['src/store/docs.ts', 'test/store/docs.test.ts'] }],
      neighbours: { outcome: 'Teams search their own documents.', trustBoundaries: ['team boundary'], slices: [{ id: 'S3', title: 'Search UI', relation: 'depends on this slice' }] },
      expectedFiles: ['src/search/excerpt.ts'],
      notes: ['The owner prefers small functions.'],
    },
    ...over,
  };
}

export const finding = (id: string, over: Record<string, string> = {}) => ({
  id, severity: 'blocker', summary: `finding ${id} summary`, assertion: `assert ${id}`, reproduction: 'node probe.js', acceptanceId: 'AC-2', ...over,
});

export function repairInputs(over: Partial<PackInputs> = {}): PackInputs {
  return inputs({
    repair: {
      previousAttempt: 1, previousHead: HEAD, findings: [finding('F-1')],
      receipts: [{ checkId: 'unit', state: 'fail', cause: 'exit_nonzero', outputExcerpt: 'not ok 3 - denies other teams' }, { checkId: 'lint', state: 'pass', cause: null, outputExcerpt: '' }],
    },
    context: {
      ...inputs().context,
      history: [{ attempt: 1, head: HEAD, checks: [{ checkId: 'unit', state: 'fail', cause: 'exit_nonzero' }], checker: null, findings: [] }],
    },
    ...over,
  });
}

export function checkerInputs(over: Partial<PackInputs> = {}): PackInputs {
  const { notes: _n, ...ctx } = inputs().context!;
  return inputs({
    candidate: { base: BASE, head: HEAD, changedPaths: ['src/search/excerpt.ts', 'test/search/excerpt.test.ts'] },
    guard: { flagged: true, paths: ['test/search/excerpt.test.ts'], weakened: [], reviewPaths: ['test/search/excerpt.test.ts'] },
    context: ctx,
    ...over,
  });
}

export const forRole = (role: PackRole, over: Partial<PackInputs> = {}): PackInputs => (role === 'checker' ? checkerInputs(over) : role === 'repair' ? repairInputs(over) : inputs(over));

/** A slice whose binding text alone is about `n` bytes, so budgets near it are interesting. */
export const bigGoal = (n: number): string => 'Goal sentence that keeps going. '.repeat(Math.ceil(n / 31)).slice(0, n);
