import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { inspectRun, resumeRun } from '../../src/recovery/index.ts';
import { makeProject } from '../controller/harness.ts';

test('a state dir that is a symlink into the repo is refused before anything is read or written', async () => {
  const p = makeProject();
  try {
    const inside = join(p.repo.root, 'private');
    mkdirSync(inside);
    const link = join(p.stateDir, '..', 'sneaky-link');
    symlinkSync(inside, link, 'junction');
    const deps = p.deps({ stateDir: link, store: undefined });
    const out = await resumeRun(deps);
    assert.equal(out.state, 'blocked');
    assert.equal(out.blockers[0]?.kind, 'state_dir');
    assert.match(out.blockers[0]?.what ?? '', /resolves inside the repository/);
    assert.match(out.safeNextAction, /outside the repository/);
    assert.deepEqual(readdirSync(inside), []);
    assert.equal(existsSync(join(inside, 'events.jsonl')), false);
    assert.equal((await inspectRun(deps)).blockers[0]?.kind, 'state_dir');
  } finally { p.cleanup(); }
});

test('a state dir that sits directly inside the repo is refused too', async () => {
  const p = makeProject();
  try {
    const out = await resumeRun(p.deps({ stateDir: join(p.repo.root, '.state'), store: undefined }));
    assert.equal(out.state, 'blocked');
    assert.equal(out.blockers[0]?.kind, 'state_dir');
    assert.equal(existsSync(join(p.repo.root, '.state')), false);
  } finally { p.cleanup(); }
});
