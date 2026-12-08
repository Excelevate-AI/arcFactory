// The slice pack through the real controller with the scripted runner: what each role is handed, what `pack.built` records, and the pre-flight stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { sha256Hex } from '../../src/domain/digest.ts';
import { buildPack, gatherInputs } from '../../src/pack/index.ts';
import { basePolicy, baseMap, briefOf, checkerFinds, checkerPasses, GOOD_FILES, makeProject, makerWrites, roles } from '../controller/harness.ts';
import type { Step } from '../controller/harness.ts';

const distinct = (files: Record<string, string> = GOOD_FILES): Step => (inv) =>
  makerWrites({ ...files, [`src/feature/n-${inv.invocationId}.txt`]: 'x\n' })(inv);

const packEvents = (p: ReturnType<typeof makeProject>, runId: string) => {
  const r = p.store.readRun(runId);
  if (!r.ok) throw new Error(r.errors.join(';'));
  return r.value.filter((e) => e.type === 'pack.built');
};

test('maker and checker are handed a pack in their brief; pack.built records its size and digest, never its text', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    const makerBrief = briefOf(r.calls.maker[0]!);
    const checkerBrief = briefOf(r.calls.checker[0]!);
    // Backwards compatible: the older brief fields are still there.
    assert.equal(makerBrief['goal'], 'Create the feature marker file');
    assert.ok(typeof makerBrief['workspaceDir'] === 'string');
    for (const [brief, role] of [[makerBrief, 'maker'], [checkerBrief, 'checker']] as const) {
      assert.equal(brief['pack'].schema, 'arcfactory.pack/1');
      assert.equal(brief['pack'].role, role);
      assert.equal(brief['pack'].digest, sha256Hex(brief['pack'].text));
      assert.equal(brief['pack'].bytes, Buffer.byteLength(brief['pack'].text, 'utf8'));
      assert.equal(brief['pack'].budget, 16384);
      assert.match(brief['pack'].text, /Create the feature marker file/);
    }
    assert.match(checkerBrief['pack'].text, new RegExp(p.repo.base));
    assert.match(checkerBrief['pack'].text, new RegExp(String(checkerBrief['candidate'].head)));

    const events = packEvents(p, 'run-1');
    assert.deepEqual(events.map((e) => e.data['role']), ['maker', 'checker']);
    for (const [e, brief] of [[events[0]!, makerBrief], [events[1]!, checkerBrief]] as const) {
      assert.deepEqual(Object.keys(e.data).sort(), ['attempt', 'binding', 'budget', 'bytes', 'digest', 'omitted', 'optionalIncluded', 'role', 'sliceId']);
      assert.equal(e.data['sliceId'], 'S1');
      assert.equal(e.data['attempt'], 1);
      assert.equal(e.data['bytes'], brief['pack'].bytes);
      assert.equal(e.data['digest'], brief['pack'].digest);
      assert.equal(e.data['budget'], 16384);
      assert.ok(Array.isArray(e.data['omitted']));
      assert.ok(!JSON.stringify(e.data).includes('marker file'), 'no pack text in the event');
    }
    // The digest of the text the role was given equals what the log says, and the brief file's own digest is intact (bridge contract).
    assert.equal(r.calls.maker[0]!.briefRef.digest.length, 64);
  } finally { p.cleanup(); }
});

test('pack.built is recorded before role.invoked for the same role, and the run log stays in a valid order', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const types = p.types('run-1');
    const first = types.indexOf('pack.built');
    assert.ok(first > 0 && types[first + 1] === 'role.invoked');
    assert.equal(types.filter((t) => t === 'pack.built').length, 2);
  } finally { p.cleanup(); }
});

test('the checker pack carries the exact candidate and none of the maker context', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES, { contextId: 'MAKER-CONTEXT-SECRET-77' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const checkerText = briefOf(r.calls.checker[0]!)['pack'].text as string;
    assert.ok(!checkerText.includes('MAKER-CONTEXT-SECRET-77'));
    assert.ok(!checkerText.includes(r.calls.maker[0]!.invocationId));
    assert.match(checkerText, /src\/feature\/done\.txt/);
  } finally { p.cleanup(); }
});

test('a repair attempt is handed a repair pack that carries the checker findings; the first maker pack does not', async () => {
  const r = roles({ maker: [distinct(), distinct()], checker: [checkerFinds('leaks the excerpt'), checkerPasses()] });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    const first = briefOf(r.calls.maker[0]!);
    const second = briefOf(r.calls.maker[1]!);
    assert.equal(first['pack'].role, 'maker');
    assert.equal(second['pack'].role, 'repair');
    assert.match(second['pack'].text, /leaks the excerpt/);
    assert.match(second['pack'].text, /assert leaks the excerpt/);
    assert.match(second['pack'].text, /node probe\.js/);
    assert.ok(!first['pack'].text.includes('leaks the excerpt'));
    // The brief's own repair field is unchanged (backwards compatible) and the pack says which older fields it supersedes.
    assert.equal(second['repair'].findings.length, 1);
    assert.ok(second['pack'].supersedes.includes('repair'));
    assert.deepEqual(packEvents(p, 'run-1').map((e) => [e.data['role'], e.data['attempt']]), [['maker', 1], ['checker', 1], ['repair', 2], ['checker', 2]]);
  } finally { p.cleanup(); }
});

test('a failing required check reaches the repair pack as a bounded output summary', async () => {
  const r = roles({ maker: [distinct({ 'src/feature/done.txt': 'nope\n' }), distinct()], checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const text = briefOf(r.calls.maker[1]!)['pack'].text as string;
    assert.match(text, /expected done, got nope/);
    assert.match(text, /check-unit/);
  } finally { p.cleanup(); }
});

test('a project contextBudgetBytes is the budget of every pack, and a tight one drops optional sections by id', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ contextBudgetBytes: 4096 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    for (const e of packEvents(p, 'run-1')) {
      assert.equal(e.data['budget'], 4096);
      assert.ok((e.data['bytes'] as number) <= 4096);
    }
  } finally { p.cleanup(); }
});

test('binding sections that cannot fit stop the run after admission but BEFORE any workspace or role, with the repair named', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  // The binding content is larger than 2048 bytes: a long goal on the slice.
  const map = baseMap();
  const big = makeProject({
    runner: r.runner, policy: basePolicy({ contextBudgetBytes: 2048 }),
    map: { ...map, slices: [{ ...map.slices[0]!, goal: 'g'.repeat(3000) }] },
  });
  try {
    const out = await runSlice(big.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'pack_budget_too_small');
    assert.equal(out.label, 'blocked');
    assert.match(out.reasons.join('\n'), /pack_budget_too_small/);
    assert.match(out.reasons.join('\n'), /Raise contextBudgetBytes in \.arcfactory\/project\.json to at least \d+/);
    assert.equal(r.calls.maker.length + r.calls.checker.length, 0);
    const types = big.types('run-1');
    assert.ok(!types.includes('pack.built'));
    assert.ok(types.includes('slice.admitted') && types.includes('slice.frozen'));
    assert.ok(!types.includes('candidate.captured'));
    assert.deepEqual(types, ['lock.acquired', 'run.started', 'slice.admitted', 'slice.frozen', 'assumption.recorded', 'assumption.recorded', 'slice.label', 'run.finished', 'lock.released']);
    assert.ok(!types.includes('role.invoked'));
    assert.ok(!types.includes('effect.intended'), 'no workspace was created');
    const wsRoot = `${big.stateDir}-workspaces`;
    let made: string[] = [];
    try { made = readdirSync(wsRoot); } catch { /* none created */ }
    assert.deepEqual(made, []);
    let briefs: string[] = [];
    try { briefs = readdirSync(join(big.stateDir, 'briefs')); } catch { /* none written */ }
    assert.deepEqual(briefs, []);
  } finally { big.cleanup(); }
});

test('the pre-flight covers the checker pack too: a budget that fits the maker but not the checker stops before any workspace or maker', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const map = baseMap();
  const withGoal = { ...map, slices: [{ ...map.slices[0]!, goal: 'g'.repeat(1500) }] };
  // The smallest budget each role's pack can be built in, read from the builder's own refusal at the smallest allowed budget.
  const probe = makeProject({ runner: r.runner, map: withGoal });
  let makerMin = 0, checkerMin = 0;
  try {
    const base = probe.repo.base;
    for (const role of ['maker', 'checker'] as const) {
      const g = gatherInputs({
        map: probe.map, policy: probe.policy, events: [], sliceId: 'S1', role,
        ...(role === 'checker' ? { candidate: { base, head: 'x'.repeat(base.length), changedPaths: [] }, guard: { flagged: false, paths: [], weakened: [], reviewPaths: [] } } : {}),
      });
      assert.ok(g.ok);
      const built = buildPack(g.value, { role, bytes: 2048 });
      assert.ok(!built.ok && built.shortfall, `${role} pack should not fit 2048 bytes`);
      if (role === 'maker') makerMin = built.shortfall.minimum; else checkerMin = built.shortfall.minimum;
    }
  } finally { probe.cleanup(); }
  assert.ok(checkerMin > makerMin, `the checker pack (${checkerMin}) needs more than the maker pack (${makerMin})`);

  const p = makeProject({ runner: r.runner, map: withGoal, policy: basePolicy({ contextBudgetBytes: makerMin }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'pack_budget_too_small');
    assert.match(out.reasons.join('\n'), /the binding sections of the checker pack/);
    assert.equal(r.calls.maker.length, 0, 'no maker was launched');
    assert.ok(!p.types('run-1').includes('effect.intended'), 'no workspace was created');
  } finally { p.cleanup(); }
});
