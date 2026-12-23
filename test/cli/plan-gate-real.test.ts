// Coordinator question: does a REAL run refuse a product-size map with no signed plan approval before any maker launches, even though run's own pre-check
// (refusedForUnsignedPlan) only refuses a map that carries a display-only approval block?
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNIT_SCRIPT } from '../controller/harness.ts';
import { mapObject, recipeJson, withRun } from './helpers.ts';

test('a real run of a product-size map with no signed plan approval refuses before any maker or check launches', async () => {
  const h = withRun();
  try {
    h.write('.arcfactory/project.json', recipeJson({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }] }));
    h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({ size: 'product', trustBoundaries: ['not_applicable: gate test'] }), null, 2)}\n`);
    const r = await h.run('run', 'S1', '--yes-risk');
    assert.notEqual(r.code, 0, r.out + r.err);
    assert.equal(h.calls.runnerRun, 0, 'no role was invoked');
    assert.match(r.out + r.err, /plan|approv/i);
  } finally { h.cleanup(); }
});
