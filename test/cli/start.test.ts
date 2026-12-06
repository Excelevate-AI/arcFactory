import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import { makeHarness, recipeJson } from './helpers.ts';
import type { Harness } from './helpers.ts';

const GOAL = 'add a read-only health endpoint';
const readJson = (h: Harness, rel: string) => JSON.parse(readFileSync(join(h.repo.root, ...rel.split('/')), 'utf8')) as Record<string, any>;

test('start without a definition of done waits for that exact decision and writes nothing', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL);
    assert.equal(r.code, 2);
    assert.match(r.out, /^waiting: missing decision: definition of done\./);
    assert.match(r.out, /--done "<observable result>"/);
    assert.equal(existsSync(join(h.repo.root, 'docs', 'arcfactory', 'brief.json')), false);
  } finally { h.cleanup(); }
});

test('start writes a brief proposal with sourced assumptions, an unresolved route, and no invented plan', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL, '--done', 'GET /health returns 200', '--constraint', 'no new dependencies', '--assume', 'service listens on port 8080');
    assert.equal(r.code, 0);
    assert.match(r.out, /brief proposal written: docs\/arcfactory\/brief\.json, docs\/arcfactory\/brief\.md/);
    assert.match(r.out, /Route: unresolved \(/);
    assert.match(r.out, /assumption: service listens on port 8080 \[source: owner, --assume\]/);
    assert.match(r.out, /No plan was invented: no project map exists yet\./);
    assert.match(r.out, /Size is not resolved, so a map is required before any maker runs/);
    const brief = readJson(h, 'docs/arcfactory/brief.json');
    assert.equal(brief['goal'], GOAL);
    assert.deepEqual(brief['constraints'], ['no new dependencies']);
    assert.deepEqual(brief['definitionOfDone'], ['GET /health returns 200']);
    assert.deepEqual(brief['assumptions'], [{ text: 'service listens on port 8080', source: 'owner, --assume' }]);
    assert.deepEqual(brief['route'], { status: 'unresolved', reason: 'no route was stated: pass --job and --size, or resolve it with the pinned arcStack planner' });
    assert.equal(existsSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json')), false);
    assert.match(readFileSync(join(h.repo.root, 'docs', 'arcfactory', 'brief.md'), 'utf8'), /^# Brief proposal\n\n\*\*Goal:\*\* add a read-only health endpoint/);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
    const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
    assert.ok(dir.ok);
    const store = openRunStore(dir.value);
    assert.ok(store.ok);
    const events = store.value.read();
    assert.ok(events.ok);
    assert.deepEqual(events.value.map((e) => [e.type, e.data['text'], e.data['source']]), [['assumption.recorded', 'service listens on port 8080', 'owner, --assume']]);
    const again = await h.run('start', GOAL, '--done', 'x');
    assert.equal(again.code, 1);
    assert.match(again.err, /^error: docs\/arcfactory\/brief\.json already exists/);
  } finally { h.cleanup(); }
});

test('a goal that touches authentication raises the risk floor to product and requires a reviewed, approved map', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', 'add login with password reset', '--done', 'a user can sign in', '--job', 'build', '--size', 'feature');
    assert.equal(r.code, 0);
    assert.match(r.out, /Route: build, size product \(stated size feature, raised: authentication: text mentions "login"\)/);
    assert.match(r.out, /Product work needs a reviewed project map and the owner's plan approval before any maker runs/);
    assert.equal(existsSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json')), false);
    assert.equal(readJson(h, 'docs/arcfactory/brief.json')['route'].size, 'product');
  } finally { h.cleanup(); }
});

test('feature size with --slice-paths and --checks writes one proposal slice that validates and is not approved', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL, '--done', 'GET /health returns 200', '--job', 'build', '--size', 'feature', '--slice-paths', 'src/health/,test/health/', '--checks', 'unit', '--owner', 'richard');
    assert.equal(r.code, 0);
    assert.match(r.out, /proposal map written: docs\/arcfactory\/map\.json \(revision 1, one slice S1, not approved\)/);
    const map = readJson(h, 'docs/arcfactory/map.json');
    assert.equal(map['approval'], null);
    assert.deepEqual(map['slices'][0].allowedPaths, ['src/health/', 'test/health/']);
    assert.deepEqual(map['slices'][0].checkIds, ['unit']);
    assert.equal(map['slices'][0].owner, 'richard');
    assert.deepEqual(map['acceptance'], [{ id: 'AC-1', text: 'GET /health returns 200', checkIds: ['unit'] }]);
    const valid = await h.run('plan', 'validate');
    assert.equal(valid.code, 0);
  } finally { h.cleanup(); }
});

test('start refuses a check id the recipe does not define, and slice paths without a stated route', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const unknownCheck = await h.run('start', GOAL, '--done', 'ok', '--job', 'build', '--size', 'feature', '--slice-paths', 'src/', '--checks', 'nope', '--owner', 'richard');
    assert.equal(unknownCheck.code, 1);
    assert.match(unknownCheck.err, /^error: check "nope" is not configured in \.arcfactory\/project\.json/);
    assert.equal(existsSync(join(h.repo.root, 'docs', 'arcfactory', 'brief.json')), false);
    const noRoute = await h.run('start', GOAL, '--done', 'ok', '--slice-paths', 'src/', '--checks', 'unit', '--owner', 'richard');
    assert.equal(noRoute.code, 0);
    assert.match(noRoute.out, /No map written: the route is unresolved, so pass --job and --size to draft a one-slice proposal\./);
  } finally { h.cleanup(); }
});

test('start can create the recipe first when --project and --arcstack are given and none exists', async () => {
  const h = makeHarness();
  try {
    const missing = await h.run('start', GOAL, '--done', 'ok');
    assert.equal(missing.code, 1);
    assert.match(missing.err, /^error: \.arcfactory\/project\.json not found/);
    const r = await h.run('start', GOAL, '--done', 'ok', '--project', 'proj-new', '--arcstack', '1.2.3');
    assert.equal(r.code, 0);
    assert.match(r.out, /created: \.arcfactory\/project\.json/);
    assert.equal(readJson(h, '.arcfactory/project.json')['projectId'], 'proj-new');
  } finally { h.cleanup(); }
});
