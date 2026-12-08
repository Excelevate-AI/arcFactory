import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, mapObject, recipeJson } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { countOf, editFile, events, exists, readText, REQ_FILE, reqFile, reqProject, UNIT } from './helpers.ts';

let h: Harness;
afterEach(() => h?.cleanup());
const flat = (s: string): string => s.replace(/\s+/g, ' ');

// ---- init ---------------------------------------------------------------------------------------------------------------------

test('init is dry by default: it shows the skeleton and writes nothing', async () => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson());
  const r = await h.run('requirements', 'init');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Would write docs\/arcfactory\/requirements\.json/);
  assert.match(r.out, /"id": "FR-1"/);
  assert.match(r.out, /Nothing was written\. Run with --write/);
  assert.equal(exists(h, REQ_FILE), false);
});

test('init --write creates the skeleton, tells the owner the next steps, and refuses to overwrite', async () => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson());
  const w = await h.run('requirements', 'init', '--write');
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /wrote docs\/arcfactory\/requirements\.json/);
  assert.match(w.out, /requirements: \{ "file": "docs\/arcfactory\/requirements\.json" \}/);
  const parsed = JSON.parse(readText(h, REQ_FILE));
  assert.equal(parsed.projectId, 'proj-cli');
  assert.equal(parsed.requirements.length, 2);
  const before = readText(h, REQ_FILE);
  for (const args of [['requirements', 'init', '--write'], ['requirements', 'init']]) {
    const again = await h.run(...args);
    assert.equal(again.code, 1);
    assert.match(again.err, /^error: docs\/arcfactory\/requirements\.json already exists; init never overwrites a file/);
    assert.match(again.err, /work changed: no/);
  }
  assert.equal(readText(h, REQ_FILE), before);
});

test('init refuses to write through a symbolic link, even a dangling one', async (t) => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson());
  mkdirSync(join(h.repo.root, 'docs', 'arcfactory'), { recursive: true });
  try { symlinkSync(join(h.repo.root, 'elsewhere.json'), join(h.repo.root, REQ_FILE), 'file'); } catch { return t.skip('no symlinks here'); }
  const r = await h.run('requirements', 'init', '--write');
  assert.equal(r.code, 1);
  assert.match(r.err, /already exists/);
  assert.equal(existsSync(join(h.repo.root, 'elsewhere.json')), false);
});

test('a skeleton can never pass check, even when slices cover its placeholder ids', async () => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson({ checks: [UNIT] }));
  await h.run('requirements', 'init', '--write');
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({ requirements: { file: REQ_FILE }, slices: [{ ...(mapObject() as any).slices[0], covers: ['FR-1', 'AC-1'] }] }), null, 2)}\n`);
  const r = await h.run('requirements', 'check');
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /FR-1 is still the placeholder text/);
  assert.match(r.out, /AC-1 is still the placeholder text/);
  const approve = await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk');
  assert.equal(approve.code, 1);
  assert.match(approve.err, /placeholder/);
  assert.equal(countOf(h, 'requirements.approved'), 0);
});

// ---- check ----------------------------------------------------------------------------------------------------------------------

test('check on a clean ledger exits 0 and prints the matrix both ways', async () => {
  h = reqProject();
  const r = await h.run('requirements', 'check');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /REQUIREMENTS CHECK: docs\/arcfactory\/requirements\.json \(digest [0-9a-f]{12}\)/);
  assert.match(r.out, /2 requirements, 2 covered, 2 proved/);
  assert.match(flat(r.out), /FR-1 S1 proved/);
  assert.match(flat(r.out), /S1 covers FR-1, AC-1/);
  assert.match(r.out, /No problems\./);
});

test('check exits 2 with every problem and its exact repair; --json carries the same', async () => {
  h = reqProject({ slice: { covers: ['FR-1', 'FR-9'], checkIds: ['unit'] } });
  const r = await h.run('requirements', 'check');
  assert.equal(r.code, 2);
  assert.match(r.out, /PROBLEMS \(2\)/);
  assert.match(r.out, /AC-1 is covered by no slice/);
  assert.match(r.out, /slice S1 covers FR-9, which is not in docs\/arcfactory\/requirements\.json/);
  assert.match(r.out, /repair: add "AC-1" to the covers list/);
  const j = await h.run('requirements', 'check', '--json');
  assert.equal(j.code, 2);
  const parsed = JSON.parse(j.out);
  assert.equal(parsed.schema, 'arcfactory.requirements-check/1');
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.problems.map((p: { code: string }) => p.code), ['uncovered', 'unknown']);
});

test('check: unproved names the slice and the repair; a missing file points at init; errors (no map) exit 1', async () => {
  h = reqProject({ recipe: { checks: [{ ...UNIT, required: false }] } });
  const r = await h.run('requirements', 'check');
  assert.equal(r.code, 2);
  assert.match(r.out, /FR-1 is covered only by slice S1, which has no required check/);
  h.cleanup();
  h = reqProject({ file: null });
  const m = await h.run('requirements', 'check');
  assert.equal(m.code, 2);
  assert.match(m.out, /docs\/arcfactory\/requirements\.json does not exist, but the map opts in/);
  assert.match(m.out, /arcfactory requirements init --write/);
  h.cleanup();
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson());
  const none = await h.run('requirements', 'check');
  assert.equal(none.code, 1);
  assert.match(none.err, /docs\/arcfactory\/map\.json not found/);
});

test('check on a project that does not opt in says so, exits 0, and mentions a stray file as information only', async () => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson()); h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  const r = await h.run('requirements', 'check');
  assert.equal(r.code, 0);
  assert.match(r.out, /not in use: the map has no "requirements" key/);
  h.write(REQ_FILE, JSON.stringify(reqFile()));
  const info = await h.run('requirements', 'check');
  assert.equal(info.code, 0);
  assert.match(info.out, /info: docs\/arcfactory\/requirements\.json exists but the map has no "requirements" key/);
});

test('hostile text in the file is printed as visible escapes in check and show', async () => {
  h = reqProject({ file: reqFile({ requirements: [{ id: 'FR-1', kind: 'functional', text: 'ok\u001b[31m‮' }] }) });
  for (const sub of ['check', 'show']) {
    const r = await h.run('requirements', sub);
    assert.doesNotMatch(r.out + r.err, /[\u001b‮]/, sub);
  }
});

// ---- approve ----------------------------------------------------------------------------------------------------------------------

test('approve needs --as, a passing check, a named owner and a confirmation; nothing is recorded otherwise', async () => {
  h = reqProject();
  assert.equal((await h.run('requirements', 'approve')).code, 3);
  const noConfirm = await h.run('requirements', 'approve', '--as', 'richard');
  assert.equal(noConfirm.code, 1);
  assert.match(noConfirm.err, /approval of the requirements was not confirmed; nothing was recorded/);
  assert.match(noConfirm.err, /add --yes-risk/);
  const stranger = await h.run('requirements', 'approve', '--as', 'mallory', '--yes-risk');
  assert.equal(stranger.code, 1);
  assert.match(stranger.err, /approver "mallory" is not a named owner of this map \(owners: richard\)/);
  const bot = await h.run('requirements', 'approve', '--as', 'claude', '--yes-risk');
  assert.equal(bot.code, 1);
  assert.match(bot.err, /not a named human/);
  assert.equal(countOf(h, 'requirements.approved'), 0);
  h.cleanup();
  h = reqProject({ slice: { covers: ['FR-1'] } });
  const bad = await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /the requirements do not pass "arcfactory requirements check" \(1 problem\): AC-1 is covered by no slice/);
  assert.match(bad.err, /next: Run "arcfactory requirements check"/);
  assert.equal(countOf(h, 'requirements.approved'), 0);
});

test('approve shows what is approved, signs a requirements.approved event, and show then reads APPROVED', async () => {
  h = reqProject();
  h.answers.push('yes'); (h.io as { isTTY: boolean }).isTTY = true;
  const r = await h.run('requirements', 'approve', '--as', 'richard');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Approve the requirements of proj-cli as richard\./);
  assert.match(r.out, /File: docs\/arcfactory\/requirements\.json, digest [0-9a-f]{12}/);
  assert.match(r.out, /Requirements: 2 \(functional 1, quality 0, acceptance 1\)\./);
  assert.match(r.out, /Coverage: 2 covered, 2 proved/);
  assert.match(r.out, /does not prove the checks test them/);
  assert.match(r.out, /Approval key: [0-9a-f]{16}, created by arcfactory init at/);
  assert.match(r.out, /approved: requirements [0-9a-f]{12} by richard at 2026-12-06T10:00:00\.000Z/);
  const ev = events(h).filter((e) => e.type === 'requirements.approved');
  assert.equal(ev.length, 1);
  assert.match(String(ev[0]!.data['approvalMac']), /^v2:[0-9a-f]{64}$/);
  assert.equal(ev[0]!.data['projectId'], 'proj-cli');
  assert.equal('mapRevision' in ev[0]!.data || 'revision' in ev[0]!.data, false, 'bound to the file digest and project, not the plan revision');
  const show = await h.run('requirements', 'show');
  assert.match(show.out, /APPROVED by richard/);
  const again = await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk');
  assert.equal(again.code, 1);
  assert.match(again.err, /already approved by richard/);
  assert.equal(countOf(h, 'requirements.approved'), 1);
});

test('approve refuses with the key repair when init was never run, recording nothing', async () => {
  h = reqProject({ key: false });
  const r = await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk');
  assert.equal(r.code, 1);
  assert.match(r.err, /this project has no approval key/);
  assert.match(r.err, /Run "arcfactory init" once/);
  assert.equal(countOf(h, 'requirements.approved'), 0);
});

test('whitespace and key-order edits keep the approval; a content edit stales it (show says STALE)', async () => {
  h = reqProject();
  await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk');
  h.write(REQ_FILE, JSON.stringify(JSON.parse(readText(h, REQ_FILE)), null, 6).replace(/\n/g, '\r\n'));
  assert.match((await h.run('requirements', 'show')).out, /APPROVED by richard/);
  editFile(h, REQ_FILE, (s) => s.replace('says done.', 'says finished.'));
  const stale = await h.run('requirements', 'show');
  assert.match(stale.out, /Requirements: STALE: docs\/arcfactory\/requirements\.json changed since it was approved/);
});

// ---- show / usage ---------------------------------------------------------------------------------------------------------------

test('show is read-only, prints the table, the approval state and what is and is not proved', async () => {
  h = reqProject();
  const before = events(h).length;
  const r = await h.run('requirements', 'show');
  assert.equal(r.code, 0, r.err);
  assert.match(flat(r.out), /ID Kind Covered by Proved Text/);
  assert.match(flat(r.out), /FR-1 functional S1 yes The marker file exists and says done\./);
  assert.match(r.out, /Requirements: NOT APPROVED/);
  assert.match(r.out, /proves: that the owner approved the requirement text and which slices declare them\. It does not prove that the checks test the requirement\./);
  assert.equal(events(h).length, before);
  assert.equal(h.calls.runnerRun + h.calls.fetch, 0);
});

test('show on a project that does not opt in says the ledger is not in use', async () => {
  h = makeHarness(); h.write('.arcfactory/project.json', recipeJson()); h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  const r = await h.run('requirements', 'show');
  assert.equal(r.code, 0);
  assert.match(r.out, /not in use: the map has no "requirements" key/);
});

test('usage: help, unknown subcommand, bad flags, and the top-level command list', async () => {
  h = makeHarness();
  assert.match((await h.run('requirements', '--help')).out, /^usage: arcfactory requirements init \[--write\]/);
  assert.match((await h.run('--help')).out, /requirements init\|check\|show\|approve/);
  for (const args of [['requirements'], ['requirements', 'frob'], ['requirements', 'check', '--colour'], ['requirements', 'init', '--yes-risk'], ['requirements', 'approve', '--as']]) {
    assert.equal((await h.run(...args)).code, 3, args.join(' '));
  }
  writeFileSync(join(h.repo.root, 'x'), '');
});
