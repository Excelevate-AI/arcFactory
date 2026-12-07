import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { exportProject, recipeJson } from './helpers.ts';
import type { Harness } from './helpers.ts';
import { withRun } from './helpers.ts';
import { UNIT_SCRIPT } from '../controller/harness.ts';

/** A real, ready slice (real run through the CLI) whose recipe names a release authority. */
async function readyProject(authority?: string): Promise<{ h: Harness; head: string; base: string }> {
  const h = withRun();
  const dest = exportProject(h);
  h.write('.arcfactory/project.json', recipeJson({
    checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }],
    exportDestinations: [dest],
    ...(authority === undefined ? {} : { releaseAuthority: authority }),
  }));
  const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(ran.code, 0, ran.err + ran.out);
  const status = JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string; base: string } };
  return { h, head: status.candidate.head, base: status.candidate.base };
}

test('AF-035: release prints the exact accepted candidate, each required check with its observed time, the recovery reference and the named authority', async () => {
  const { h, head, base } = await readyProject('Dana Release-Owner');
  try {
    const calls = { ...h.calls };
    const r = await h.run('release');
    assert.deepEqual(h.calls, calls, 'release makes no model, role or network call');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^RELEASE DECISION SHEET: proj-cli, slice S1/);
    assert.match(r.out, new RegExp(`Candidate: base ${base} head ${head}`));
    assert.match(r.out, /Plan revision: 1/);
    assert.match(r.out, /unit: pass, observed 2026-12-06T10:\d\d:\d\d\.\d{3}Z/);
    assert.match(r.out, new RegExp(`Return to base: ${base}`));
    assert.match(r.out, /RELEASE AUTHORITY: Dana Release-Owner/);
    assert.match(r.out, /UNCHECKED GAPS: none/);
  } finally { h.cleanup(); }
});

import { openRunStore, projectStateDir } from '../../src/store/index.ts';
import { git } from '../workspace/helpers.ts';
import { makeHarness, mapJson } from './helpers.ts';

function store(h: Harness) {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  const s = openRunStore(dir.value, h.clock);
  assert.ok(s.ok);
  return s.value;
}
const presented = (h: Harness) => { const r = store(h).read(); assert.ok(r.ok); return r.value.filter((e) => e.type === 'release.presented'); };

test('AF-035: a presentable sheet records one release.presented event naming the exact candidate; reading it twice does not change the candidate', async () => {
  const { h, head, base } = await readyProject('Dana Release-Owner');
  try {
    assert.equal(presented(h).length, 0);
    assert.equal((await h.run('release')).code, 0);
    const events = presented(h);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.sliceId, 'S1');
    assert.equal(events[0]!.data['head'], head);
    assert.equal(events[0]!.data['base'], base);
    assert.equal(events[0]!.data['authority'], 'Dana Release-Owner');
    const status = JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string }; ready: { claim: string } };
    assert.equal(status.candidate.head, head);
    assert.equal(status.ready.claim, 'ready_for_owner_review');
  } finally { h.cleanup(); }
});

test('AF-035: when the candidate head moved after the ready label the sheet is NOT PRESENTABLE, exit 2, and no release.presented event is written', async () => {
  const { h, head } = await readyProject('Dana Release-Owner');
  try {
    store(h).append({ type: 'candidate.captured', runId: 'run-late', sliceId: 'S1', attempt: 2, data: { base: head, head: 'e'.repeat(head.length), changedPaths: [] } });
    const r = await h.run('release');
    assert.equal(r.code, 2, r.err + r.out);
    assert.match(r.out, /^RELEASE DECISION SHEET: proj-cli, slice S1\nNOT PRESENTABLE/);
    assert.match(r.out, /reason: .*predates the candidate change/);
    assert.doesNotMatch(r.out, /RELEASE AUTHORITY: Dana/);
    assert.equal(presented(h).length, 0);
  } finally { h.cleanup(); }
});

test('AF-035: the recovery reference names the private ref that pins the candidate and the staged packet directory', async () => {
  const { h, head } = await readyProject('Dana Release-Owner');
  try {
    git(h.repo.root, 'update-ref', 'refs/arcfactory/t-run-1/partial-1', head);
    git(h.repo.root, 'update-ref', 'refs/arcfactory/t-run-1/partial-2', h.repo.base);
    const r = await h.run('release');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Private ref pinning the candidate: refs\/arcfactory\/t-run-1\/partial-1\n/);
    assert.match(r.out, /Staged proof packet: .*packets[\\/]S1-[0-9a-f]{7}\n/);
    assert.match(r.out, new RegExp(`Candidate to restore: ${head}`));
  } finally { h.cleanup(); }
});

test('AF-035: with no releaseAuthority the CLI sheet says nobody can authorize release, and plan approval is not authority', async () => {
  const { h } = await readyProject();
  try {
    const r = await h.run('release');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^RELEASE AUTHORITY NOT NAMED: nobody can authorize release from this record\.$/m);
    assert.match(r.out, /Plan approval does NOT authorize merge or production exposure\./);
    assert.match(r.out, /arcFactory performs neither a merge nor a deploy/);
  } finally { h.cleanup(); }
});

test('AF-035: output has no ANSI escape and hostile text in the recipe is sanitized; --json is one parseable document', async () => {
  const { h, head } = await readyProject('Dana\n\u001b[31mfake line\u001b[0m');
  try {
    const r = await h.run('release');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.includes('\u001b'), false);
    assert.match(r.out, /^RELEASE AUTHORITY: Dana\\n\\x1b\[31mfake line/m);
    const j = await h.run('release', '--json');
    assert.equal(j.code, 0, j.err);
    assert.equal(j.out.includes('\u001b'), false);
    const doc = JSON.parse(j.out) as { schema: string; presentable: boolean; candidate: { head: string }; authority: { name: string } };
    assert.equal(doc.authority.name, 'Dana\\n\\x1b[31mfake line\\x1b[0m');
    assert.equal(doc.schema, 'arcfactory.release/1');
    assert.equal(doc.presentable, true);
    assert.equal(doc.candidate.head, head);
  } finally { h.cleanup(); }
});

test('AF-035: release --slice names a slice with no run: NOT PRESENTABLE, exit 2; an unknown flag is a usage error', async () => {
  const { h } = await readyProject('Dana Release-Owner');
  try {
    const r = await h.run('release', '--slice', 'S7');
    assert.equal(r.code, 2);
    assert.match(r.out, /slice S7 is not in the project map/);
    assert.equal((await h.run('release', '--bogus')).code, 3);
  } finally { h.cleanup(); }
});

test('AF-035: release with no project state yet prints NOT PRESENTABLE rather than failing', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    h.write('docs/arcfactory/map.json', mapJson());
    const r = await h.run('release');
    assert.equal(r.code, 2, r.err);
    assert.match(r.out, /NOT PRESENTABLE/);
    assert.match(r.out, /no slice has been run/);
  } finally { h.cleanup(); }
});
