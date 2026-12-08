import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptedRunner } from '../../src/bridge/index.ts';
import type { Invocation } from '../../src/bridge/index.ts';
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
  const h = makeHarness({ key: false });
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
    assert.deepEqual(brief['route'], { status: 'unresolved', source: 'unresolved', reason: 'no route was stated: pass --job and --size, or resolve it with the pinned arcStack planner' });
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

// ---- planner route and size (AF-004) -------------------------------------------------------------------------------
// The planner is the one fake here: a scripted bridge runner, labelled simulated by scriptedRunner.
function planner(route: unknown, over: Record<string, unknown> = {}) {
  const seen: Invocation[] = [];
  const runner = scriptedRunner((inv) => {
    seen.push(inv);
    return {
      schemaVersion: 1, invocationId: inv.invocationId, arcstackVersion: inv.pinnedArcstackVersion, role: inv.role, stage: inv.stage,
      inputRevision: inv.inputRevision, status: 'ok', artifacts: [], contextId: 'planner-ctx', ...(route === undefined ? {} : { route }), ...over,
    };
  });
  return { runner, seen };
}
const DONE = ['--done', 'GET /health returns 200'];

test('--planner records the planner route and size, and the invocation is a read-only planner discover call', async () => {
  const p = planner({ job: 'build', size: 'feature' });
  const h = makeHarness({ runner: p.runner });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL, ...DONE, '--planner');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Route: build, size feature \(from the arcStack planner\)/);
    assert.deepEqual(readJson(h, 'docs/arcfactory/brief.json')['route'], { status: 'stated', job: 'build', size: 'feature', source: 'planner' });
    assert.deepEqual(h.calls, { runnerFactory: 1, runnerRun: 1, fetch: 0 });
    const inv = p.seen[0]!;
    assert.equal(inv.role, 'planner');
    assert.equal(inv.stage, 'discover');
    assert.equal(inv.pinnedArcstackVersion, '1.2.3');
    assert.deepEqual(inv.policy, { allowRepoLog: false, allowPush: false, allowPr: false });
    assert.deepEqual(inv.allowedPaths, []);
    assert.ok(existsSync(inv.briefRef.path));
  } finally { h.cleanup(); }
});

test('a lower planner size never lowers what classifyRisk requires: login text still makes it product', async () => {
  const h = makeHarness({ runner: planner({ job: 'build', size: 'spike' }).runner });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', 'add login with password reset', ...DONE, '--planner');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Route: build, size product \(planner size spike, raised: authentication: text mentions "login"\)/);
    const route = readJson(h, 'docs/arcfactory/brief.json')['route'];
    assert.equal(route.size, 'product');
    assert.equal(route.source, 'planner');
    assert.equal(existsSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json')), false);
  } finally { h.cleanup(); }
});

test('the owner stated size wins over a lower planner size; a higher planner size raises it', async () => {
  const lower = makeHarness({ runner: planner({ job: 'build', size: 'spike' }).runner });
  try {
    lower.write('.arcfactory/project.json', recipeJson());
    const r = await lower.run('start', GOAL, ...DONE, '--job', 'fix', '--size', 'feature', '--planner');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readJson(lower, 'docs/arcfactory/brief.json')['route'], { status: 'stated', job: 'fix', size: 'feature', source: 'owner' });
  } finally { lower.cleanup(); }
  const higher = makeHarness({ runner: planner({ job: 'build', size: 'product' }).runner });
  try {
    higher.write('.arcfactory/project.json', recipeJson());
    const r = await higher.run('start', GOAL, ...DONE, '--job', 'fix', '--size', 'spike', '--planner');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Route: fix, size product \(owner size spike, raised by the planner\)/);
    assert.deepEqual(readJson(higher, 'docs/arcfactory/brief.json')['route'], { status: 'stated', job: 'fix', size: 'product', source: 'planner' });
  } finally { higher.cleanup(); }
});

test('a blocked, malformed, or non-factory planner answer leaves the route unresolved with the reason, and start still succeeds', async () => {
  const cases: [string, Record<string, unknown> | undefined, RegExp][] = [
    ['blocked', { route: undefined, status: 'blocked', blockedReason: 'no repo access' }, /planner reported blocked: no repo access/],
    ['no route', { route: undefined }, /planner returned no route/],
    ['non-factory job', { route: { job: 'understand', size: 'spike' } }, /planner routed to "understand", which is not an arcFactory build job/],
  ];
  for (const [name, over, reason] of cases) {
    const h = makeHarness({ runner: planner(undefined, over).runner });
    try {
      h.write('.arcfactory/project.json', recipeJson());
      const r = await h.run('start', GOAL, ...DONE, '--planner');
      assert.equal(r.code, 0, `${name}: ${r.err}`);
      assert.match(r.out, /Route: unresolved/, name);
      const route = readJson(h, 'docs/arcfactory/brief.json')['route'];
      assert.equal(route.status, 'unresolved', name);
      assert.equal(route.source, 'unresolved', name);
      assert.match(route.reason, reason, name);
    } finally { h.cleanup(); }
  }
  const h = makeHarness({ runner: scriptedRunner(() => 'All done! Route is build/feature.') });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL, ...DONE, '--planner');
    assert.equal(r.code, 0, r.err);
    assert.match(readJson(h, 'docs/arcfactory/brief.json')['route'].reason, /planner blocked \(malformed\)/);
  } finally { h.cleanup(); }
});

test('--planner without any configured runner fails with the exact repair and writes nothing', async () => {
  const h = makeHarness({ noRunner: true });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL, ...DONE, '--planner');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: no role runner is configured/);
    assert.equal(existsSync(join(h.repo.root, 'docs', 'arcfactory', 'brief.json')), false);
  } finally { h.cleanup(); }
});

test('without --planner no runner is built even when one is configured', async () => {
  const h = makeHarness({ runner: planner({ job: 'build', size: 'feature' }).runner });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('start', GOAL, ...DONE);
    assert.equal(r.code, 0);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
    assert.equal(readJson(h, 'docs/arcfactory/brief.json')['route'].source, 'unresolved');
  } finally { h.cleanup(); }
});
