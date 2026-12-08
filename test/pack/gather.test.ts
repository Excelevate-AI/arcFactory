import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPack, PACK_BUDGET } from '../../src/pack/index.ts';
import { candidateOf, dependencyOutcomes, gatherInputs, historyOf, latestRunOf, repairOf, scopeFor } from '../../src/pack/gather.ts';
import type { PackRole } from '../../src/pack/index.ts';
import type { ProjectMap, RunEvent } from '../../src/domain/types.ts';
import { baseMap, basePolicy, baseSlice } from '../controller/harness.ts';

let seq = 0;
const ev = (type: RunEvent['type'], runId: string, sliceId: string, attempt: number | undefined, data: Record<string, unknown>): RunEvent =>
  ({ seq: ++seq, ts: '2026-12-06T10:00:00.000Z', type, runId, sliceId, ...(attempt !== undefined ? { attempt } : {}), data });

const MAKER_PROSE = 'MAKER-SELF-REPORT-5521: I reasoned that the tests were wrong';

function twoSliceMap(over: Partial<ProjectMap> = {}): ProjectMap {
  return baseMap({
    slices: [baseSlice({ id: 'S1', title: 'Store', allowedPaths: ['src/store/index.ts', 'src/store/'] }), baseSlice({ id: 'S2', title: 'Search', dependsOn: ['S1'], goal: 'Search the store' }), baseSlice({ id: 'S3', title: 'UI', dependsOn: ['S2'] })],
    ...over,
  });
}

function log(): RunEvent[] {
  seq = 0;
  return [
    ev('slice.admitted', 'run-1', 'S1', undefined, {}),
    ev('role.result', 'run-1', 'S1', 1, { role: 'maker', ok: true, blockedReason: MAKER_PROSE }),
    ev('candidate.captured', 'run-1', 'S1', 1, { base: 'a'.repeat(40), head: 'c'.repeat(40), changedPaths: ['src/store/index.ts'] }),
    ev('slice.label', 'run-1', 'S1', undefined, { label: 'ready_for_owner_review' }),
    ev('slice.admitted', 'run-2', 'S2', undefined, {}),
    ev('candidate.captured', 'run-2', 'S2', 1, { base: 'c'.repeat(40), head: '1'.repeat(40), changedPaths: ['src/search/a.ts'] }),
    ev('check.receipt', 'run-2', 'S2', 1, { checkId: 'unit', state: 'fail', cause: 'exit_nonzero', candidateHead: '1'.repeat(40), outputExcerpt: 'boom: expected done' }),
    ev('checker.result', 'run-2', 'S2', 1, { verdict: 'fail', candidateHead: '1'.repeat(40), findings: [{ id: 'F-1', severity: 'blocker', summary: 'checker says no', assertion: 'a', reproduction: 'r' }] }),
    ev('repair.requested', 'run-2', 'S2', 1, { previousHead: '1'.repeat(40), findings: [{ id: 'F-1', severity: 'blocker', summary: 'checker says no', assertion: 'a', reproduction: 'r' }] }),
    ev('candidate.captured', 'run-2', 'S2', 2, { base: 'c'.repeat(40), head: '2'.repeat(40), changedPaths: ['src/search/a.ts'] }),
    ev('check.receipt', 'run-2', 'S2', 2, { checkId: 'unit', state: 'fail', cause: 'exit_nonzero', candidateHead: '2'.repeat(40), outputExcerpt: 'again' }),
    ev('checker.result', 'run-2', 'S2', 2, { verdict: 'fail', candidateHead: '2'.repeat(40), findings: [{ id: 'F-2', severity: 'major', summary: 'still no', assertion: 'a', reproduction: 'r' }] }),
    ev('repair.requested', 'run-2', 'S2', 2, { previousHead: '2'.repeat(40), findings: [{ id: 'F-2', severity: 'major', summary: 'still no', assertion: 'a', reproduction: 'r' }] }),
    ev('note', 'run-2', 'S2', 2, { kind: 'maker-diary', text: MAKER_PROSE }),
  ];
}

test('scopeFor is the scope admission freezes: the slice, its acceptance items, the relevant checks and the trimmed constraints', () => {
  const map = baseMap({ constraints: ['  keep names ', '', 'no deps'] });
  const s = scopeFor(map, basePolicy(), 'S1')!;
  assert.equal(s.slice.id, 'S1');
  assert.deepEqual(s.acceptance.map((a) => a.id), ['AC-1']);
  assert.deepEqual(s.checks.map((c) => c.id), ['unit']);
  assert.deepEqual(s.constraints, ['keep names', 'no deps']);
  assert.equal(scopeFor(map, basePolicy(), 'nope'), undefined);
});

test('facts come from the log: the latest run, the candidate, the repair request with the receipts of the head it was about', () => {
  const events = log();
  assert.equal(latestRunOf(events, 'S2'), 'run-2');
  assert.equal(latestRunOf(events, 'S9'), null);
  assert.deepEqual(candidateOf(events, 'run-2', 'S2'), { base: 'c'.repeat(40), head: '2'.repeat(40), changedPaths: ['src/search/a.ts'], attempt: 2 });
  const repair = repairOf(events, 'run-2', 'S2')!;
  assert.equal(repair['previousHead'], '2'.repeat(40));
  assert.equal(repair['previousAttempt'], 2);
  assert.deepEqual(repair['previousReceipts'], [{ checkId: 'unit', state: 'fail', cause: 'exit_nonzero', outputExcerpt: 'again' }]);
  assert.equal(repairOf(events, 'run-1', 'S1'), null);
});

test('history is what was tried before the attempt: older attempts carry their findings, the one just before leaves them to the repair section', () => {
  const h = historyOf(log(), 'run-2', 'S2', 3);
  assert.deepEqual(h.map((a) => a.attempt), [1, 2]);
  assert.deepEqual(h[0]!.findings.map((f) => f.id), ['F-1']);
  assert.deepEqual(h[1]!.findings, []);
  assert.deepEqual(h[0]!.checks, [{ checkId: 'unit', state: 'fail', cause: 'exit_nonzero' }]);
  assert.equal(h[1]!.head, '2'.repeat(40));
  assert.deepEqual(historyOf(log(), 'run-2', 'S2', 1), []);
});

test('only dependencies that reached ready_for_owner_review have an outcome', () => {
  const map = twoSliceMap();
  assert.deepEqual(dependencyOutcomes(log(), map, map.slices[1]!), [{ id: 'S1', title: 'Store', label: 'ready_for_owner_review', head: 'c'.repeat(40), changedPaths: ['src/store/index.ts'] }]);
  assert.deepEqual(dependencyOutcomes(log(), map, map.slices[2]!), [], 'S2 is not ready');
});

test('gatherInputs builds each role\'s inputs from the map, the recipe and the log, and the pack builds from them', () => {
  const map = twoSliceMap();
  const events = log();
  for (const role of ['maker', 'repair', 'checker'] as PackRole[]) {
    const g = gatherInputs({
      map, policy: basePolicy(), events, sliceId: 'S2', role, run: { runId: 'run-2', attempt: 3 },
      ...(role === 'checker' ? { candidate: { base: 'c'.repeat(40), head: '2'.repeat(40), changedPaths: ['src/search/a.ts'] }, guard: { flagged: false, paths: [], weakened: [], reviewPaths: [] } } : {}),
      ...(role === 'repair' ? { repair: repairOf(events, 'run-2', 'S2')! } : {}),
    });
    assert.ok(g.ok, role);
    const p = buildPack(g.value, { role, bytes: PACK_BUDGET.default });
    assert.ok(p.ok, `${role}: ${p.ok ? '' : p.errors.join()}`);
    assert.match(p.value.text, /slice: S2/);
    assert.ok(p.value.sections.some((s) => s.id === 'dependency_outcomes'), `${role}: completed dependency S1`);
    assert.ok(p.value.sections.some((s) => s.id === 'neighbours'));
    // neighbours: S1 is a dependency, S3 depends on this slice
    assert.match(p.value.text, /S1 \(dependency\)/);
    assert.match(p.value.text, /S3 \(depends on this slice\)/);
    assert.equal(p.value.sections.some((s) => s.id === 'history'), role === 'repair', `${role}: history belongs to the repair role only`);
    // nothing a maker wrote about itself reaches any pack
    assert.ok(!p.value.text.includes('MAKER-SELF-REPORT'), role);
  }
  const maker = gatherInputs({ map, policy: basePolicy(), events, sliceId: 'S1', role: 'maker' });
  assert.ok(maker.ok && maker.value.context?.expectedFiles?.join() === 'src/store/index.ts', 'a file named outright in the scope is the hint');
  assert.ok(!gatherInputs({ map, policy: basePolicy(), events, sliceId: 'nope', role: 'maker' }).ok);
});

test('the risk size and gates are the ones admission computes, so an auth slice names its security_review gate', () => {
  const map = baseMap({ size: 'product', trustBoundaries: ['x'], slices: [baseSlice({ allowedPaths: ['src/auth/'], goal: 'Add login' })] });
  const g = gatherInputs({ map, policy: basePolicy(), events: [], sliceId: 'S1', role: 'maker' });
  assert.ok(g.ok);
  assert.equal(g.value.risk.size, 'product');
  assert.ok(g.value.risk.gates.includes('security_review') && g.value.risk.gates.includes('product_plan_approval'));
});

test('requirements are quoted only when the map opts in and the slice covers some; an unknown id says so', () => {
  const file = { schemaVersion: 1 as const, projectId: 'proj-ctl', requirements: [{ id: 'FR-1', kind: 'functional' as const, text: 'It works.' }] };
  const optedIn = twoSliceMap({ requirements: { file: 'docs/arcfactory/requirements.json' }, slices: [baseSlice({ covers: ['FR-1', 'FR-7'] })] });
  const g = gatherInputs({ map: optedIn, policy: basePolicy(), events: [], sliceId: 'S1', role: 'maker', requirements: { state: 'approved', digest: 'd'.repeat(64), file } });
  assert.ok(g.ok);
  assert.deepEqual(g.value.requirements!.items.map((r) => [r.id, r.kind]), [['FR-1', 'functional'], ['FR-7', 'unknown']]);
  const none = gatherInputs({ map: twoSliceMap(), policy: basePolicy(), events: [], sliceId: 'S1', role: 'maker', requirements: { state: 'approved', file } });
  assert.ok(none.ok && none.value.requirements === undefined, 'a map that does not opt in has none');
  const unreadable = gatherInputs({ map: optedIn, policy: basePolicy(), events: [], sliceId: 'S1', role: 'maker', requirements: { state: 'unreadable' } });
  assert.ok(unreadable.ok && /could not be read/.test(unreadable.value.requirements!.items[0]!.text));
});
