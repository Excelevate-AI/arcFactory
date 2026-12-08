import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, mapJson, recipeJson } from './helpers.ts';

// NFR-02: local commands need no model turn and no network. Every external seam is a sentinel that counts calls.
test('doctor, init, start, plan, status, packet and approve touch neither the role runner nor the network', async () => {
  const h = makeHarness();
  try {
    await h.run('init', '--project', 'proj-cli', '--arcstack', '1.2.3');
    h.write('.arcfactory/project.json', recipeJson());
    await h.run('doctor');
    await h.run('doctor', '--json');
    await h.run('start', 'add a read-only health endpoint', '--done', 'GET /health returns 200');
    h.write('docs/arcfactory/map.json', mapJson());
    await h.run('plan', 'validate');
    await h.run('plan', 'show');
    await h.run('plan', 'approve', '--as', 'richard', '--yes');
    await h.run('status');
    await h.run('status', '--json');
    await h.run('packet');
    await h.run('approve', 'nope', '--as', 'richard', '--yes');
    await h.run('resume', '--inspect');
    const release = await h.run('release');
    assert.equal(release.code, 2, 'release reads the records and says NOT PRESENTABLE: no slice has run');
    assert.match(release.out, /NOT PRESENTABLE/);
    await h.run('release', '--json');
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});
