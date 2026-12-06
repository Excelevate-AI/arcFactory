import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness } from './helpers.ts';

test('init creates the recipe and guidance, listing what was created', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('init', '--project', 'proj-cli', '--arcstack', '1.2.3');
    assert.equal(r.code, 0);
    assert.match(r.out, /created: \.arcfactory\/project\.json/);
    assert.match(r.out, /created: \.arcfactory\/README\.md/);
    const policy = JSON.parse(readFileSync(join(h.repo.root, '.arcfactory', 'project.json'), 'utf8')) as { projectId: string; arcstackVersion: string };
    assert.equal(policy.projectId, 'proj-cli');
    assert.equal(policy.arcstackVersion, '1.2.3');
  } finally { h.cleanup(); }
});

test('init never overwrites: a second run preserves the edited recipe byte for byte', async () => {
  const h = makeHarness();
  try {
    await h.run('init', '--project', 'proj-cli', '--arcstack', '1.2.3');
    const file = join(h.repo.root, '.arcfactory', 'project.json');
    writeFileSync(file, '{"projectId":"proj-cli","arcstackVersion":"1.2.3","checks":[],"maxAttempts":2}\n');
    const r = await h.run('init', '--project', 'other', '--arcstack', '9.9.9');
    assert.equal(r.code, 0);
    assert.match(r.out, /preserved: \.arcfactory\/project\.json/);
    assert.equal(readFileSync(file, 'utf8'), '{"projectId":"proj-cli","arcstackVersion":"1.2.3","checks":[],"maxAttempts":2}\n');
  } finally { h.cleanup(); }
});

test('init without its required flags is a usage error (exit 3); an invalid pin is a refusal in the error shape', async () => {
  const h = makeHarness();
  try {
    const missing = await h.run('init', '--project', 'p');
    assert.equal(missing.code, 3);
    assert.match(missing.err, /--arcstack/);
    const bad = await h.run('init', '--project', 'p', '--arcstack', 'latest');
    assert.equal(bad.code, 1);
    assert.match(bad.err, /^error: .*arcstackVersion/);
    assert.match(bad.err, /\nstage: init\nwork changed: no\ncandidate: none\nnext: /);
  } finally { h.cleanup(); }
});
