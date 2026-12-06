import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { makeHarness } from './helpers.ts';

const demoModule = new URL('../../src/demo/index.ts', import.meta.url);

test('demo is a labelled placeholder until src/demo exists', { skip: existsSync(demoModule) ? 'src/demo/index.ts exists; the real demo is exercised by its own tests' : false }, async () => {
  const h = makeHarness();
  try {
    const r = await h.run('demo');
    assert.equal(r.code, 0);
    assert.equal(r.out, 'demo is provided by `arcfactory demo` in wave 3\n');
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});
