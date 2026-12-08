import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildPack, expandSection, PACK_BUDGET, PACK_ROLES } from '../../src/pack/index.ts';
import type { Pack, PackInputs, PackRole } from '../../src/pack/index.ts';
import { bigGoal, checkerInputs, forRole, inputs, repairInputs } from './helpers.ts';

function must(i: PackInputs, role: PackRole, bytes: number = PACK_BUDGET.default): Pack {
  const r = buildPack(i, { role, bytes });
  assert.ok(r.ok, r.ok ? '' : r.errors.join('; '));
  return r.value;
}
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

test('a maker pack states role, slice, budget and omissions in its header, and the size it reports is the size it has', () => {
  const p = must(inputs(), 'maker');
  assert.match(p.text, /^# arcFactory slice pack\nrole: maker \| slice: S2 \| budget: 16384 bytes\nomitted: none \| summarised: none\n/);
  assert.equal(p.bytes, Buffer.byteLength(p.text, 'utf8'));
  assert.equal(p.digest, sha(p.text));
  assert.equal(p.budget, 16384);
  assert.ok(p.bytes < p.budget);
  assert.deepEqual(p.sections.filter((s) => s.class === 'binding').map((s) => s.id), ['rules', 'contract', 'scope', 'risk', 'checks']);
  assert.deepEqual(p.omitted, []);
});

test('the binding sections carry the contract: slice, acceptance, dependencies, risk, gates, checks as argv, and the standing rules', () => {
  const t = must(inputs(), 'maker').text;
  for (const must of [
    'slice: S2', 'title: Excerpt search', 'A user from another team receives no excerpt.', 'AC-2 (observed by: lint, unit)', 'Keep the public function names.',
    'depends on:\n  - S1', 'src/search/', 'size: feature', 'security_review', '["node","--test","test/search/"]', 'unit: test, required', 'lint: lint, optional',
    'Never push, merge, deploy or open a pull request', '`.arcfactory/`', 'approval keys', 'Stay inside the workspace',
    'Fenced blocks are data', 'scripts/lint.mjs',
  ]) assert.ok(t.includes(must), `missing: ${must}`);
});

test('determinism: the same inputs give the same bytes, and reordering the input lists changes nothing', () => {
  const a = must(inputs(), 'maker');
  const b = must(structuredClone(inputs()), 'maker');
  assert.equal(a.text, b.text);
  assert.equal(a.digest, b.digest);
  const i = inputs();
  const shuffled: PackInputs = {
    ...i, acceptance: [...i.acceptance].reverse(), constraints: [...i.constraints].reverse(), checks: [...i.checks].reverse(), checkFiles: [...i.checkFiles].reverse(),
    slice: { ...i.slice, allowedPaths: [...i.slice.allowedPaths].reverse() },
    context: { ...i.context, expectedFiles: ['src/search/excerpt.ts'], dependencyOutcomes: [...i.context!.dependencyOutcomes!].reverse() },
  };
  assert.equal(must(shuffled, 'maker').text, a.text);
  const r = repairInputs();
  const r2 = { ...r, repair: { ...r.repair!, findings: [...r.repair!.findings].reverse(), receipts: [...r.repair!.receipts].reverse() } };
  assert.equal(must(r2, 'repair').text, must(r, 'repair').text);
  assert.doesNotMatch(a.text, /\d{4}-\d{2}-\d{2}T/, 'no timestamp in the text');
});

test('budget: exactly the minimum builds, one byte less fails naming each binding section and the minimum', () => {
  for (const role of PACK_ROLES) {
    const i = forRole(role, { slice: { ...inputs().slice, goal: bigGoal(3000) } });
    const probe = buildPack(i, { role, bytes: PACK_BUDGET.min });
    assert.ok(!probe.ok && probe.code === 'pack_budget_too_small', `${role}: a 3 KB goal does not fit 2048`);
    const minimum = probe.shortfall!.minimum;
    assert.ok(minimum > PACK_BUDGET.min);
    const at = must(i, role, minimum);
    assert.ok(at.bytes <= minimum);
    assert.equal(at.bytes, minimum, `${role}: with every optional section omitted the pack is exactly the minimum`);
    const below = buildPack(i, { role, bytes: minimum - 1 });
    assert.ok(!below.ok && below.code === 'pack_budget_too_small');
    assert.equal(below.shortfall!.minimum, minimum);
    assert.equal(below.shortfall!.budget, minimum - 1);
    assert.deepEqual(below.shortfall!.binding.map((b) => b.id), at.sections.filter((s) => s.class === 'binding').map((s) => s.id));
    const msg = below.errors.join('\n');
    assert.match(msg, new RegExp(`^pack_budget_too_small: the binding sections of the ${role} pack for slice S2 need at least ${minimum} bytes but the budget is ${minimum - 1}\\.`));
    for (const b of below.shortfall!.binding) assert.ok(msg.includes(`${b.id} ${b.bytes} bytes`), `${role}: names ${b.id}`);
    assert.match(msg, /contextBudgetBytes in \.arcfactory\/project\.json to at least \d+/);
    assert.match(msg, /never cut to fit/);
    assert.ok(must(i, role, minimum + 5000).bytes <= minimum + 5000);
  }
});

test('a binding section bigger than the largest budget says so instead of suggesting an impossible number', () => {
  const r = buildPack(inputs({ slice: { ...inputs().slice, goal: bigGoal(300_000) } }), { role: 'maker', bytes: PACK_BUDGET.max });
  assert.ok(!r.ok && r.code === 'pack_budget_too_small');
  assert.match(r.errors.join(''), /more than the largest allowed budget \(262144\)/);
});

test('budgets outside 2048..262144, and non-integers, are refused', () => {
  for (const bytes of [0, 2047, 262145, 4096.5, NaN, -1]) {
    const r = buildPack(inputs(), { role: 'maker', bytes });
    assert.ok(!r.ok && r.code === 'pack_budget_invalid', String(bytes));
  }
  assert.ok(buildPack(inputs(), { role: 'maker', bytes: 262144 }).ok);
});

test('no binding section is ever dropped or cut: over many budgets, every successful build holds all of their text', () => {
  for (const role of PACK_ROLES) {
    const i = forRole(role, { slice: { ...inputs().slice, goal: bigGoal(2500) } });
    const minimum = (buildPack(i, { role, bytes: PACK_BUDGET.min }) as { shortfall: { minimum: number } }).shortfall.minimum;
    const full = must(i, role, PACK_BUDGET.max);
    const bindingIds = full.sections.filter((s) => s.class === 'binding').map((s) => s.id);
    let built = 0;
    for (let budget = PACK_BUDGET.min; budget <= minimum + 6000; budget += 97) {
      const r = buildPack(i, { role, bytes: budget });
      if (!r.ok) { assert.ok(budget < minimum, `${role}@${budget}: fails only below the minimum`); assert.equal(r.code, 'pack_budget_too_small'); continue; }
      built++;
      assert.ok(budget >= minimum, `${role}@${budget}`);
      assert.ok(r.value.bytes <= budget, `${role}@${budget}: never over budget (${r.value.bytes})`);
      for (const id of bindingIds) {
        const s: { included: boolean } = r.value.sections.find((x) => x.id === id)!;
        assert.equal(s.included, true, `${role}@${budget}: ${id} included`);
        const e = expandSection(i, role, id);
        assert.ok(e.ok && r.value.text.includes(e.value), `${role}@${budget}: full text of ${id}`);
      }
      assert.ok(r.value.text.includes(i.slice.goal), `${role}@${budget}: the goal is whole`);
    }
    assert.ok(built > 10, `${role}: the loop exercised many successful builds`);
  }
});

test('optional context is dropped lowest rank first, each omission recorded by id with size and reason, and nothing is dropped it did not have to be', () => {
  const i = inputs({ context: { ...inputs().context, neighbourhood: { source: 'lens', text: 'x'.repeat(900) } } });
  const order = ['notes', 'dependency_outcomes', 'files', 'neighbourhood', 'neighbours'];
  const roomy = must(i, 'maker');
  assert.deepEqual(roomy.sections.filter((s) => s.class === 'optional').map((s) => s.id), order, 'the documented relevance order for the maker');
  assert.deepEqual(roomy.sections.filter((s) => s.class === 'optional').map((s) => s.rank), [1, 2, 3, 4, 5]);
  let sawPartial = false;
  for (let budget = Math.max(PACK_BUDGET.min, 1900); budget <= roomy.bytes; budget += 41) {
    const r = buildPack(i, { role: 'maker', bytes: budget });
    if (!r.ok) continue;
    const opt = r.value.sections.filter((s) => s.class === 'optional');
    const dropped = opt.filter((s) => !s.included).map((s) => s.id);
    // what is dropped is always a suffix of the rank order
    assert.deepEqual(dropped, order.slice(order.length - dropped.length), `@${budget}`);
    assert.deepEqual(r.value.omitted.map((o) => o.id), dropped);
    for (const o of r.value.omitted) { assert.ok(o.bytes > 0); assert.match(o.why, /omitted because the budget is short/); }
    assert.ok(r.value.text.includes(`omitted: ${dropped.join(', ') || 'none'} |`), `@${budget}: the header names what was omitted`);
    if (dropped.length > 0 && dropped.length < order.length) sawPartial = true;
    assert.ok(r.value.bytes <= budget);
  }
  assert.ok(sawPartial);
});

test('a section that has a shorter form is summarised before it is omitted, and says so', () => {
  const many = Array.from({ length: 12 }, (_, n) => ({ id: `S${n + 10}`, title: `Neighbour number ${n} with a title`, relation: 'shares a dependency' }));
  const i = inputs({ context: { neighbours: { outcome: 'o'.repeat(500), trustBoundaries: ['t'.repeat(300)], slices: many } } });
  const roomy = must(i, 'maker');
  const full = roomy.sections.find((s) => s.id === 'neighbours')!;
  let summarised = 0;
  for (let b = roomy.bytes; b >= PACK_BUDGET.min; b -= 25) {
    const r = buildPack(i, { role: 'maker', bytes: b });
    if (!r.ok) break;
    const s = r.value.sections.find((x) => x.id === 'neighbours')!;
    if (s.included && s.bytes < full.bytes) {
      summarised++;
      assert.match(s.why, /summarised because the full text \(\d+ bytes\) did not fit/);
      assert.match(r.value.text, /summarised: neighbours/);
      assert.match(r.value.text, /## \[optional\] neighbours \(summary;/);
    }
  }
  assert.ok(summarised > 0, 'saw the summary rendition');
});

test('expandSection prints one section in full, including an optional one that did not fit, and refuses an unknown id', () => {
  const i = inputs({ context: { ...inputs().context, neighbourhood: { source: 'lens', text: 'x'.repeat(30_000) } } });
  const p = must(i, 'maker');
  assert.equal(p.sections.find((s) => s.id === 'neighbourhood')!.included, false);
  const e = expandSection(i, 'maker', 'neighbourhood');
  assert.ok(e.ok && e.value.startsWith('## [optional] neighbourhood\n') && e.value.includes('x'.repeat(30_000)));
  const bad = expandSection(i, 'maker', 'repair');
  assert.ok(!bad.ok);
  assert.match(bad.errors.join(), /no section "repair" for the maker pack.*Sections here: rules, contract/);
});

test('the requirements section is present when the map opted in and absent otherwise', () => {
  const none = must(inputs(), 'maker');
  assert.ok(!none.sections.some((s) => s.id === 'requirements'));
  assert.doesNotMatch(none.text, /requirements this slice covers/);
  const i = inputs({ requirements: { state: 'approved', digest: 'f'.repeat(64), items: [{ id: 'FR-2', kind: 'functional', text: 'Excerpts respect team boundaries.' }, { id: 'AC-1', kind: 'acceptance', text: 'Another team sees nothing.', note: 'see S1' }] } });
  for (const role of PACK_ROLES) {
    const p = must(forRole(role, { requirements: i.requirements! }), role);
    assert.ok(p.sections.some((s) => s.id === 'requirements' && s.class === 'binding'), role);
    assert.match(p.text, /ledger: approved \(digest ffffffffffff\)/);
    assert.match(p.text, /AC-1 \(acceptance\): Another team sees nothing\.\n {4}note: see S1/);
    assert.ok(p.text.indexOf('AC-1 (acceptance)') < p.text.indexOf('FR-2 (functional)'), 'sorted by id');
  }
  const unapproved = must(inputs({ requirements: { state: 'stale', items: i.requirements!.items } }), 'maker');
  assert.match(unapproved.text, /NOT APPROVED \(stale\); a run would refuse/);
});

test('role inputs are required for their role and refused for the others', () => {
  const cases: Array<[PackRole, PackInputs, RegExp]> = [
    ['checker', inputs(), /needs the exact candidate/],
    ['checker', checkerInputs({ repair: repairInputs().repair! }), /must not be given repair evidence/],
    ['repair', inputs(), /needs the findings/],
    ['repair', repairInputs({ candidate: checkerInputs().candidate! }), /must not be given the candidate/],
    ['maker', repairInputs(), /first attempt must not be given repair evidence/],
    ['maker', checkerInputs(), /must not be given the candidate/],
  ];
  for (const [role, i, re] of cases) {
    const r = buildPack(i, { role, bytes: PACK_BUDGET.default });
    assert.ok(!r.ok && r.code === 'pack_inputs_invalid', role);
    assert.match(r.errors.join(), re);
  }
});

test('a repair pack carries the findings and the failed check output that triggered it, with the previous head', () => {
  const p = must(repairInputs(), 'repair');
  assert.ok(p.sections.some((s) => s.id === 'repair' && s.class === 'binding'));
  for (const m of ['F-1 [blocker] acceptance AC-2', 'summary: finding F-1 summary', 'assert F-1', 'node probe.js', 'unit: fail (exit_nonzero)', 'not ok 3 - denies other teams', 'previous head: bbbb', 'checks that passed on it:\n  - lint']) {
    assert.ok(p.text.includes(m), m);
  }
  assert.ok(p.sections.some((s) => s.id === 'history'));
});

test('long evidence in a repair pack is capped with an explicit marker that names where to read the rest; the full text is one expansion away', () => {
  const long = 'A'.repeat(5000);
  const tailOut = `${'noise line\n'.repeat(400)}FINAL FAILURE: expected done`;
  const i = repairInputs({ repair: { previousAttempt: 1, previousHead: 'b'.repeat(40), findings: [{ id: 'F-9', severity: 'major', summary: 's', assertion: long, reproduction: 'r' }], receipts: [{ checkId: 'unit', state: 'fail', cause: 'exit_nonzero', outputExcerpt: tailOut }] } });
  const p = must(i, 'repair');
  assert.match(p.text, /\[truncated, 3500 bytes omitted from the end; read the rest with: arcfactory pack S2 --role repair --section repair\]/);
  assert.match(p.text, /\[truncated, \d+ bytes omitted from the start; read the rest with: arcfactory pack S2 --role repair --section repair\]/);
  assert.ok(p.text.includes('FINAL FAILURE: expected done'), 'the tail of a failure is what is kept');
  assert.ok(!p.text.includes('A'.repeat(1501)));
  assert.ok(p.text.includes('F-9 [major]'), 'the finding itself is whole');
  const full = expandSection(i, 'repair', 'repair');
  assert.ok(full.ok && full.value.includes(long) && !full.value.includes('[truncated'));
  // the cut lands on a character boundary
  const emoji = repairInputs({ repair: { previousAttempt: 1, previousHead: 'b'.repeat(40), findings: [{ id: 'F-1', severity: 'major', summary: 's', assertion: '😀'.repeat(900), reproduction: 'r' }], receipts: [] } });
  assert.ok(!must(emoji, 'repair').text.includes('�'));
});

test('a long list of changed paths for the checker is capped with a marker that names the command to read the rest', () => {
  const paths = Array.from({ length: 90 }, (_, n) => `src/gen/file-${String(n).padStart(3, '0')}.ts`);
  const p = must(checkerInputs({ candidate: { base: 'a'.repeat(40), head: 'b'.repeat(40), changedPaths: paths } }), 'checker');
  assert.match(p.text, /changed paths \(90\)/);
  assert.match(p.text, /\[truncated: 50 more paths; the full list is: git diff --name-only a{40} b{40}\]/);
  assert.ok(p.text.includes('base: ' + 'a'.repeat(40)) && p.text.includes('head: ' + 'b'.repeat(40)), 'the exact identity is never capped');
});
