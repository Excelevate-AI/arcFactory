import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, mapJson, recipeJson } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { reqProject } from './helpers.ts';

let h: Harness;
afterEach(() => h?.cleanup());

test('plan validate on a project that does not opt in prints exactly what it always did', async () => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson()); h.write('docs/arcfactory/map.json', mapJson());
  const r = await h.run('plan', 'validate');
  assert.equal(r.code, 0);
  assert.equal(r.out, 'map valid: docs/arcfactory/map.json (revision 1, 1 slice, size feature)\n');
});

test('plan validate on an opted-in map with a clean ledger passes and says so', async () => {
  h = reqProject();
  const r = await h.run('plan', 'validate');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^map valid: docs\/arcfactory\/map\.json/);
  assert.match(r.out, /requirements ledger: 2 requirements, 2 covered, 2 proved/);
});

test('plan validate fails on the same problems requirements check reports, with the five-line error shape', async () => {
  h = reqProject({ slice: { covers: ['FR-1', 'FR-9'] } });
  const r = await h.run('plan', 'validate');
  assert.equal(r.code, 1);
  const lines = r.err.split('\n');
  assert.match(lines[0]!, /^error: the requirements ledger has 2 problems: AC-1 is covered by no slice/);
  assert.match(lines[0]!, /slice S1 covers FR-9, which is not in docs\/arcfactory\/requirements\.json/);
  assert.equal(lines[1], 'stage: plan');
  assert.equal(lines[2], 'work changed: no');
  assert.match(lines[4]!, /^next: Run "arcfactory requirements check" for the exact repair of each problem/);
});

test('plan validate fails when the opted-in file is missing', async () => {
  h = reqProject({ file: null });
  const r = await h.run('plan', 'validate');
  assert.equal(r.code, 1);
  assert.match(r.err, /docs\/arcfactory\/requirements\.json does not exist/);
});
