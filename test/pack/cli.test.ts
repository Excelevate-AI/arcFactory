// `arcfactory pack`: a read-only preview of what a role would be handed, with a size report in bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { sha256Hex } from '../../src/domain/digest.ts';
import { snapshotTree } from '../../src/boundary/fixture.ts';
import { checkerFinds, checkerPasses, GOOD_FILES, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { makeHarness, mapObject, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';

function project(h: Harness, opts: { map?: Record<string, unknown>; recipe?: Record<string, unknown> } = {}): void {
  h.write('.arcfactory/project.json', recipeJson({
    checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }],
    ...opts.recipe,
  }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(opts.map ?? mapObject(), null, 2)}\n`);
}

const twoSlices = (): Record<string, unknown> => {
  const m = mapObject();
  const s1 = (m['slices'] as Array<Record<string, unknown>>)[0]!;
  return mapObject({ slices: [s1, { ...s1, id: 'S2', title: 'Second file', goal: 'Build on the first', dependsOn: ['S1'], allowedPaths: ['src/second/'] }] });
};

const textBefore = (out: string): string => out.slice(0, out.indexOf('\n--- size report ---'));

test('pack prints the text then a size report; the digest and bytes in the report are those of the text', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const r = await h.run('pack', 'S1');
    assert.equal(r.code, 0, r.err);
    const text = textBefore(r.out);
    assert.match(text, /^# arcFactory slice pack\nrole: maker \| slice: S1 \| budget: 16384 bytes/);
    assert.match(text, /Create the feature marker file/);
    assert.match(r.out, /--- size report ---\nbytes: \d+ of a 16384-byte budget/);
    const bytes = Number(/^bytes: (\d+) of/m.exec(r.out)![1]);
    assert.equal(bytes, Buffer.byteLength(text, 'utf8'));
    assert.match(r.out, new RegExp(`digest: sha256 ${sha256Hex(text)}`));
    assert.match(r.out, new RegExp(`about ${Math.ceil(bytes / 4)} tokens \\(heuristic: bytes/4, differs by model; not a billing figure\\)`));
    assert.match(r.out, /sections:\n {2}binding /);
    assert.match(r.out, /omitted: /);
  } finally { h.cleanup(); }
});

test('pack is read-only: no file, no state directory, no event, no role or network call', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const state = stateDirFor(h);
    const before = { repo: snapshotTree(h.repo.root).digest, state: snapshotTree(h.stateRoot).digest };
    for (const argv of [['pack', 'S1'], ['pack', 'S1', '--json'], ['pack', 'S1', '--section', 'contract'], ['pack', 'S1', '--bytes', '2048']]) {
      await h.run(...argv);
      assert.equal(snapshotTree(h.repo.root).digest, before.repo, argv.join(' '));
      assert.equal(snapshotTree(h.stateRoot).digest, before.state, argv.join(' '));
      assert.equal(existsSync(state), false, 'no state directory was created');
    }
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});

test('pack --json carries the pack, its sections and omitted ids, and a labelled token heuristic', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const r = await h.run('pack', 'S1', '--json');
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.equal(j.ok, true);
    assert.equal(j.role, 'maker');
    assert.equal(j.digest, sha256Hex(j.text));
    assert.equal(j.bytes, Buffer.byteLength(j.text, 'utf8'));
    assert.ok(j.sections.some((s: { class: string }) => s.class === 'binding'));
    assert.match(j.approxTokens.basis, /heuristic.*not a billing figure/);
  } finally { h.cleanup(); }
});

test('--bytes below the binding minimum exits 2 and names the minimum; at the minimum it shows the pack', async () => {
  const h = makeHarness({ key: false });
  try {
    const m = mapObject();
    const s1 = (m['slices'] as Array<Record<string, unknown>>)[0]!;
    project(h, { map: mapObject({ slices: [{ ...s1, goal: 'g'.repeat(3000) }] }) });
    const small = await h.run('pack', 'S1', '--bytes', '2048');
    assert.equal(small.code, 2);
    assert.match(small.err, /^error: pack_budget_too_small: the binding sections of the maker pack for slice S1 need at least (\d+) bytes but the budget is 2048\./);
    assert.match(small.err, /\nstage: pack\nwork changed: no\ncandidate: none\nnext: Raise contextBudgetBytes in \.arcfactory\/project\.json to at least \d+, or preview with --bytes \d+\.\n$/);
    const min = Number(/at least (\d+) bytes/.exec(small.err)![1]);
    assert.equal((await h.run('pack', 'S1', '--bytes', String(min))).code, 0);
    assert.equal((await h.run('pack', 'S1', '--bytes', String(min - 1))).code, 2);
    const j = await h.run('pack', 'S1', '--bytes', '2048', '--json');
    assert.equal(j.code, 2);
    assert.equal(JSON.parse(j.out).shortfall.minimum, min);
  } finally { h.cleanup(); }
});

test('an invalid --bytes is an error (exit 1) naming the range; a usage mistake is exit 3', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    for (const bad of ['abc', '100', '2047', '262145', '-5', '1.5', '']) {
      const r = await h.run('pack', 'S1', `--bytes=${bad}`);
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /^error: pack_budget_invalid: the budget must be a whole number of bytes from 2048 to 262144, got "/, bad);
    }
    assert.equal((await h.run('pack')).code, 3);
    assert.equal((await h.run('pack', 'S1', 'S2')).code, 3);
    assert.equal((await h.run('pack', 'S1', '--role', 'planner')).code, 3);
    assert.equal((await h.run('pack', 'S1', '--frob')).code, 3);
    assert.equal((await h.run('pack', 'S9')).code, 1);
    const help = await h.run('pack', '--help');
    assert.equal(help.code, 0);
    assert.ok(help.out.startsWith('usage: arcfactory pack <sliceId>'));
  } finally { h.cleanup(); }
});

test('the project contextBudgetBytes is the default budget and --bytes overrides it', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h, { recipe: { contextBudgetBytes: 4096 } });
    assert.match((await h.run('pack', 'S1')).out, /budget: 4096 bytes/);
    assert.match((await h.run('pack', 'S1', '--bytes', '8192')).out, /budget: 8192 bytes/);
  } finally { h.cleanup(); }
});

test('--section prints one section in full, including one the budget left out; an unknown id is an error', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h, { map: twoSlices() });
    const probe = await h.run('pack', 'S2', '--bytes', '2048', '--json');
    // Tight enough that something optional is left out only when the binding minimum is below 2048; otherwise search upwards.
    let omitted: string[] = [];
    for (const budget of [2048, 2300, 2600, 3000, 3500, 4000]) {
      const j = JSON.parse((await h.run('pack', 'S2', '--bytes', String(budget), '--json')).out || '{}');
      if (j.ok && j.omitted.length > 0) { omitted = j.omitted.map((o: { id: string }) => o.id); break; }
    }
    void probe;
    assert.ok(omitted.length > 0, 'some budget leaves an optional section out');
    const full = await h.run('pack', 'S2', '--section', omitted[0]!);
    assert.equal(full.code, 0, full.err);
    assert.ok(full.out.trim().length > 0);
    assert.ok(!full.out.includes('--- size report ---'));
    const contract = await h.run('pack', 'S2', '--section', 'contract');
    assert.equal(contract.code, 0);
    assert.match(contract.out, /Build on the first/);
    const unknown = await h.run('pack', 'S2', '--section', 'nope');
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /no section "nope" for the maker pack of this slice\. Sections here: /);
  } finally { h.cleanup(); }
});

test('checker and repair previews need a candidate and a requested repair; with them they show what the controller gave', async () => {
  const r = roles({ maker: [(inv) => makerWrites({ ...GOOD_FILES, [`src/feature/n-${inv.invocationId}.txt`]: 'x\n' })(inv), (inv) => makerWrites({ ...GOOD_FILES, [`src/feature/n-${inv.invocationId}.txt`]: 'x\n' })(inv)], checker: [checkerFinds('leaks the excerpt'), checkerPasses()] });
  const h = makeHarness({ runner: r.runner });
  try {
    project(h);
    const none = await h.run('pack', 'S1', '--role', 'checker');
    assert.equal(none.code, 1);
    assert.match(none.err, /^error: there is no captured candidate for slice S1/);
    assert.equal((await h.run('pack', 'S1', '--role', 'repair')).code, 1);

    const ran = await h.run('run', 'S1', '--yes-risk');
    assert.equal(ran.code, 0, ran.err + ran.out);
    // What the controller recorded for each role invocation (pack.built), against what the preview now says for the same state.
    const events = (await import('../../src/store/index.ts')).openRunStore(stateDirFor(h), h.clock);
    assert.ok(events.ok);
    const log = events.value.read();
    assert.ok(log.ok);
    const built = log.value.filter((e) => e.type === 'pack.built');
    assert.deepEqual(built.map((e) => e.data['role']), ['maker', 'checker', 'repair', 'checker']);

    const maker = JSON.parse((await h.run('pack', 'S1', '--json')).out);
    assert.equal(maker.digest, built[0]!.data['digest'], 'the maker preview is the first maker pack');
    const checker = await h.run('pack', 'S1', '--role', 'checker', '--json');
    assert.equal(checker.code, 0, checker.err);
    assert.equal(JSON.parse(checker.out).digest, built[3]!.data['digest'], 'the checker preview is the last checker pack');
    const repair = await h.run('pack', 'S1', '--role', 'repair', '--json');
    assert.equal(repair.code, 0, repair.err);
    assert.match(JSON.parse(repair.out).text, /leaks the excerpt/);
  } finally { h.cleanup(); }
});

test('run refuses before any prompt, workspace or role when the binding sections cannot fit the budget (exit 1, work changed: no)', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const h = makeHarness({ runner: r.runner });
  try {
    const m = mapObject();
    const s1 = (m['slices'] as Array<Record<string, unknown>>)[0]!;
    project(h, { map: mapObject({ slices: [{ ...s1, goal: 'g'.repeat(3000) }] }), recipe: { contextBudgetBytes: 2048 } });
    const out = await h.run('run', 'S1');
    assert.equal(out.code, 1);
    assert.match(out.err, /^error: pack_budget_too_small: the binding sections of the maker pack for slice S1 need at least \d+ bytes but the budget is 2048\./);
    assert.match(out.err, /\nstage: run\nwork changed: no\ncandidate: none\nnext: Raise contextBudgetBytes in \.arcfactory\/project\.json to at least \d+; "arcfactory pack S1" previews the result\.\n$/);
    assert.ok(!out.out.includes('Run it?'), 'no confirmation was asked for');
    assert.equal(r.calls.maker.length + r.calls.checker.length, 0);
    const opened = (await import('../../src/store/index.ts')).openRunStore(stateDirFor(h), h.clock);
    assert.ok(opened.ok);
    const log = opened.value.read();
    assert.ok(log.ok);
    assert.ok(!log.value.some((e) => e.type === 'run.started'), 'no run was started');
  } finally { h.cleanup(); }
});
