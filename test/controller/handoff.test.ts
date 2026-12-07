import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { writeMap } from '../../src/plan/index.ts';
import { basePolicy, baseMap, checkerPasses, GOOD_FILES, git, makeProject, makerWrites, resultFor, roles } from './harness.ts';

test('a ready run stages a verified proof packet privately, with the five-line report and the simulated label', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = out.candidate!.head;
    const dir = join(p.stateDir, 'packets', `S1-${head.slice(0, 7)}`);
    assert.equal(out.packet?.dir, dir);
    assert.deepEqual(out.packet?.files.map((f) => f.slice(dir.length + 1)), ['proof-packet.md', 'proof-packet.json', 'manifest.json']);
    const json = JSON.parse(readFileSync(join(dir, 'proof-packet.json'), 'utf8'));
    assert.equal(json.status, 'ready_for_owner_review');
    assert.equal(json.simulated, true);
    assert.equal(json.candidate.head, head);
    assert.equal(json.receipts[0].state, 'pass');
    assert.equal(json.checker.verdict, 'pass');
    assert.ok(json.knownGaps.some((g: string) => /docs\/arcfactory\/map\.json is not in the repository/.test(g)));
    assert.deepEqual(json.reproduction.slice(0, 1), [`git diff ${p.repo.base} ${head}`]);

    assert.equal(out.simulated, true);
    assert.equal(out.fiveLineReport.length, 5);
    assert.match(out.fiveLineReport[0]!, new RegExp(`^Change: \\[SIMULATED DEMO DATA\\] S1 "Feature file" candidate ${head.slice(0, 7)} on base ${p.repo.base.slice(0, 7)}, 1 file changed\\.$`));
    assert.match(out.fiveLineReport[1]!, /executed 1 of 1 checks on [0-9a-f]{7}: pass 1, fail 0, blocked 0; planned, not yet run: none; checker: pass\.$/);
    assert.match(out.fiveLineReport[3]!, /^Assumption: base revision [0-9a-f]{40,64} is the repository HEAD at admission/);
    assert.deepEqual(out.assumptions.slice(0, 2), [
      `base revision ${p.repo.base} is the repository HEAD at admission`,
      'no data beyond the repository is permitted: the slice declares no allowedData',
    ]);
    assert.ok(p.types('run-1').includes('packet.generated'));
    assert.equal(git(p.repo.root, 'status', '--porcelain'), '');
  } finally { p.cleanup(); }
});

test('a run that is not ready still stages a packet that says why', async () => {
  const r = roles({ maker: makerWrites({ 'src/feature/done.txt': 'nope\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }) });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const json = JSON.parse(readFileSync(join(out.packet!.dir, 'proof-packet.json'), 'utf8'));
    assert.equal(json.status, 'not_ready');
    assert.ok(json.reasons.includes('Required check "unit" is fail on the current candidate.'));
    assert.equal(json.receipts[0].state, 'fail');
    assert.match(out.fiveLineReport[4]!, /^Next action: resolve: /);
    assert.match(out.fiveLineReport[1]!, /fail 1/);
  } finally { p.cleanup(); }
});

test('a plan file that changed during the run makes the packet say STALE instead of ready (verifySources)', async () => {
  const map = baseMap();
  const mapFile = join('docs', 'arcfactory', 'map.json');
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, map });
  try {
    assert.ok((await writeMap(p.repo.root, map)).ok);
    // Someone else edits the plan after the checker finished. (A checker doing it would now block the run: D11.)
    const hooks = { boundary: (name: string) => { if (name === 'checker.result') writeFileSync(join(p.repo.root, mapFile), '{"tampered":true}\n'); } };
    const out = await runSlice(p.deps({ hooks }), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    const json = JSON.parse(readFileSync(join(out.packet!.dir, 'proof-packet.json'), 'utf8'));
    assert.equal(json.status, 'not_ready');
    assert.ok(json.reasons.includes('source map:docs/arcfactory/map.json is STALE'));
    assert.equal(json.claims.plan, 'STALE');
  } finally { p.cleanup(); }
});
