import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPolicy } from '../../src/project/index.ts';
import { tempRepo } from '../project/helpers.ts';

// WP5 rule 1: the project declares what kind of repository it is. It decides whether a guided run needs a boundary receipt.

const base = { projectId: 'p', arcstackVersion: '1.0.0' };
function load(doc: unknown) {
  const repo = tempRepo();
  try { repo.write('.arcfactory/project.json', JSON.stringify(doc)); return loadPolicy(repo.dir); } finally { repo.cleanup(); }
}

test('repositoryClass: each of the four values is accepted and kept; absent stays undeclared (undefined)', () => {
  for (const c of ['fictional', 'internal', 'client', 'public'] as const) {
    const r = load({ ...base, repositoryClass: c });
    assert.ok(r.ok, r.ok ? '' : r.errors.join(';'));
    assert.equal(r.value.repositoryClass, c);
  }
  const none = load(base);
  assert.ok(none.ok);
  assert.equal(none.value.repositoryClass, undefined);
  assert.equal('repositoryClass' in none.value, false, 'undeclared is absent, not a default value');
});

test('repositoryClass: an unknown value, a wrong type or a near miss is refused with the existing error style', () => {
  const expected = ['repositoryClass: must be one of fictional, internal, client, public'];
  for (const bad of ['Client', 'prod', '', 'client ', 42, true, null, ['client'], { class: 'client' }]) {
    const r = load({ ...base, repositoryClass: bad });
    assert.ok(!r.ok, `${JSON.stringify(bad)} must be refused`);
    assert.deepEqual(r.errors, expected, JSON.stringify(bad));
  }
});

test('repositoryClass: it is a known top-level key, so a misspelling is still an unknown key', () => {
  const r = load({ ...base, repositoryClas: 'client' });
  assert.ok(!r.ok);
  assert.deepEqual(r.errors, ['repositoryClas: unknown key']);
});
