import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness } from './helpers.ts';

test('demo --help describes the synthetic demo and runs nothing', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('demo', '--help');
    assert.equal(r.code, 0);
    assert.match(r.out, /synthetic demo/);
    assert.match(r.out, /simulated dependency labelled/);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});
