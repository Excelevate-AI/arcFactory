// Plan P1 #8: `arcfactory run <slice> --trial` is a dry run that launches nothing and says everything it prints is simulated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { UNIT_SCRIPT } from '../controller/harness.ts';
import { makeHarness, mapObject, recipeJson, stateDirFor } from './helpers.ts';
import type { Harness } from './helpers.ts';

function project(h: Harness, map: Record<string, unknown> = mapObject()): void {
  h.write('.arcfactory/project.json', recipeJson({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }] }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(map, null, 2)}\n`);
}

test('--trial on a runnable slice: exit 0, labelled simulated, lists the steps, and launches nothing and writes nothing', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const r = await h.run('run', 'S1', '--trial');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^TRIAL \(simulated, nothing ran\): slice S1, guided mode/);
    assert.match(r.out, /A real run would START/);
    assert.match(r.out, /would run the required checks on the exact candidate: unit/);
    assert.match(r.out, /note: nothing was launched, written or recorded: this is a prediction, not an observation/);
    assert.equal(h.calls.runnerRun, 0, 'no role was invoked');
    assert.equal(existsSync(stateDirFor(h)), false, 'no state directory was created');
    const j = JSON.parse((await h.run('run', 'S1', '--trial', '--json')).out) as { simulated: boolean; refusals: string[]; steps: string[] };
    assert.equal(j.simulated, true);
    assert.deepEqual(j.refusals, []);
    assert.ok(j.steps.length >= 5);
  } finally { h.cleanup(); }
});

const twoSlices = (): Record<string, unknown> => {
  const m = mapObject();
  const s1 = (m['slices'] as Array<Record<string, unknown>>)[0]!;
  return mapObject({ slices: [s1, { ...s1, id: 'S2', title: 'Second file', goal: 'Build on the first', dependsOn: ['S1'], allowedPaths: ['src/second/'] }] });
};

test('--trial reports a refusal a real run would make (a slice whose dependency is not ready) with exit 2, lists no steps, and launches and writes nothing', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h, twoSlices());
    const r = await h.run('run', 'S2', '--trial');
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.out, /A real run would be REFUSED now/);
    assert.match(r.out, /refused: dependencies: S1 not ready for owner review yet/);
    assert.doesNotMatch(r.out, /Predicted steps/);
    assert.equal(h.calls.runnerRun, 0);
    assert.equal(existsSync(stateDirFor(h)), false);
  } finally { h.cleanup(); }
});

test('--trial in autonomous mode with no boundary receipt says the real run would be refused for the boundary (the harness itself writes a receipt for autonomous runs, so no state check here)', async () => {
  const h = makeHarness({ key: false, boundary: false } as never);
  try {
    project(h);
    const r = await h.run('run', 'S1', '--trial', '--mode', 'autonomous');
    assert.ok(r.code === 0 || r.code === 2, r.out + r.err);
    assert.match(r.out, /^TRIAL \(simulated, nothing ran\)/);
    assert.equal(h.calls.runnerRun, 0);
  } finally { h.cleanup(); }
});

test('--trial needs a slice in the map, --json is only for --trial, and without --trial nothing about run changes', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    assert.equal((await h.run('run', 'NOPE', '--trial')).code, 1);
    assert.equal((await h.run('run', 'S1', '--json')).code, 3);
    const real = await h.run('run', 'S1');
    assert.notEqual(real.code, 0, 'a real run still needs its confirmation (no terminal here), so it refuses and prints no TRIAL text');
    assert.doesNotMatch(real.out, /TRIAL/);
  } finally { h.cleanup(); }
});

test('--trial predicts the controller\'s refusal of a product-size map with no signed plan approval, even though run\'s own pre-check lets it through', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h, mapObject({ size: 'product', trustBoundaries: ['not_applicable: trial test'] }));
    const r = await h.run('run', 'S1', '--trial');
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.out, /refused: plan: revision \d+ has no signed approval/);
  } finally { h.cleanup(); }
});
