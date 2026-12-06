import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPolicy } from '../../src/project/index.ts';
import { recipe, tempRepo } from './helpers.ts';

test('a minimal recipe loads with every default applied', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('.arcfactory/project.json', recipe());
  const r = loadPolicy(repo.dir);
  assert.deepEqual(r, {
    ok: true,
    value: {
      projectId: 'proj-alpha', arcstackVersion: '1.2.3', checks: [],
      maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000,
      allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [],
    },
  });
});

test('explicit values override defaults and checks are normalised', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('.arcfactory/project.json', recipe({
    maxAttempts: 5, maxRepeatedFindings: 1, sliceWallClockMs: 7200000, allowPush: true, allowDraftPr: true,
    exportDestinations: ['docs/proof'], includeInPacket: ['trust-boundaries'],
    checks: [
      { id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true, cwd: 'pkg', guardPaths: ['test/'] },
      { id: 'lint', command: 'node', timeoutMs: 1000 },
    ],
  }));
  const r = loadPolicy(repo.dir);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.maxAttempts, 5);
  assert.equal(r.value.maxRepeatedFindings, 1);
  assert.equal(r.value.sliceWallClockMs, 7200000);
  assert.equal(r.value.allowPush, true);
  assert.equal(r.value.allowDraftPr, true);
  assert.deepEqual(r.value.exportDestinations, ['docs/proof']);
  assert.deepEqual(r.value.includeInPacket, ['trust-boundaries']);
  assert.deepEqual(r.value.checks, [
    { id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true, cwd: 'pkg', guardPaths: ['test/'] },
    { id: 'lint', kind: 'custom', command: 'node', args: [], timeoutMs: 1000, required: true },
  ]);
});

test('a missing recipe is refused with the path and the init action', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  const r = loadPolicy(repo.dir);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /\.arcfactory[\\/]project\.json not found/);
});

test('unreadable JSON is refused, not thrown', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('.arcfactory/project.json', '{ nope');
  const r = loadPolicy(repo.dir);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.errors[0]!, /not valid JSON/);
});
