import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalKeyFile, openRunStore, projectStateDir } from '../../src/store/index.ts';
import { git } from '../workspace/helpers.ts';
import { exportProject, initApprovalKeyFor, makeHarness, withRun } from './helpers.ts';
import type { Harness } from './helpers.ts';

function stateDirOf(h: Harness): string {
  const dir = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(dir.ok);
  return dir.value;
}

/** A project that has run a slice, been approved and exported: private state, workspaces, staged packet, key and a repo-owned export all exist. */
async function usedProject(h: Harness): Promise<{ stateDir: string; keyFile: string; workspaces: string; exportDir: string }> {
  const dest = exportProject(h);
  const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(ran.code, 0, ran.err + ran.out);
  assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
  const exported = await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes');
  assert.equal(exported.code, 0, exported.err + exported.out);
  const stateDir = stateDirOf(h);
  return { stateDir, keyFile: approvalKeyFile({ stateDir }), workspaces: `${stateDir}-workspaces`, exportDir: dest };
}

const worktrees = (h: Harness) => git(h.repo.root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));

test('NFR-07: clean without --yes on a pipe prints exactly what it would remove and what it keeps, and removes nothing', async () => {
  const h = withRun();
  try {
    const u = await usedProject(h);
    const r = await h.run('clean');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^arcfactory clean: project proj-cli$/m);
    assert.ok(r.out.includes(`private run state: ${u.stateDir}\n`), r.out);
    assert.ok(r.out.includes(`staged proof packets: ${join(u.stateDir, 'packets')}${process.platform === 'win32' ? '\\' : '/'}S1-`), r.out);
    assert.ok(r.out.includes(`maker and checker workspaces: ${u.workspaces}\n`), r.out);
    assert.ok(r.out.includes(`approval key: ${u.keyFile}\n`), r.out);
    assert.match(r.out, /NOT removed \(owned by the repository or by other projects\):/);
    assert.match(r.out, /docs\/arcfactory\/map\.json/);
    assert.ok(r.out.includes(u.exportDir), 'the exported proof packets are listed as kept');
    assert.match(r.err, /^error: clean was not confirmed; nothing was removed\nstage: clean\nwork changed: no\n/);
    assert.match(r.err, /next: Run it on a terminal and type "yes", or add --yes\./);
    for (const p of [u.stateDir, u.keyFile, u.workspaces]) assert.equal(existsSync(p), true, p);
  } finally { h.cleanup(); }
});

test('NFR-07: clean --yes removes this project\'s state, workspaces, staged packets and key, and leaves the repository\'s own files and another project untouched', async () => {
  const a = withRun();
  const b = withRun({ key: false });
  b.io.env = { ...b.io.env, XDG_STATE_HOME: a.stateRoot, HOME: a.stateRoot, LOCALAPPDATA: a.stateRoot }; // one shared data root, two projects
  initApprovalKeyFor(b); // b's owner ran init under the shared root
  try {
    const ua = await usedProject(a);
    const ub = await usedProject(b);
    assert.notEqual(ua.stateDir, ub.stateDir);
    assert.equal(ua.keyFile === ub.keyFile, false);
    const keyB = readFileSync(ub.keyFile, 'utf8');
    const eventsB = readFileSync(join(ub.stateDir, 'events.jsonl'), 'utf8');
    const mapA = readFileSync(join(a.repo.root, 'docs/arcfactory/map.json'), 'utf8');
    assert.ok(worktrees(a).length > 1, 'the base repo has registered worktrees before clean');

    const r = await a.run('clean', '--yes');
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /removed: private run state/);
    for (const p of [ua.stateDir, ua.keyFile, ua.workspaces]) assert.equal(existsSync(p), false, `${p} is gone`);
    // The repository's own artifacts stay, and say so.
    assert.equal(readFileSync(join(a.repo.root, 'docs/arcfactory/map.json'), 'utf8'), mapA);
    assert.equal(existsSync(ua.exportDir) && existsSync(join(a.repo.root, '.arcfactory/project.json')), true);
    // No dangling worktree entry is left in the base repository.
    assert.deepEqual(worktrees(a).map((w) => w.replaceAll('\\', '/')), [`worktree ${a.repo.root}`.replaceAll('\\', '/')]);
    assert.equal(git(a.repo.root, 'worktree', 'prune', '--dry-run', '--verbose'), '');
    // The other project is exactly as it was, and still works.
    assert.equal(readFileSync(ub.keyFile, 'utf8'), keyB);
    assert.equal(readFileSync(join(ub.stateDir, 'events.jsonl'), 'utf8'), eventsB);
    assert.equal(existsSync(ub.workspaces), true);
    assert.equal(worktrees(b).length > 1, true);
    assert.equal((await b.run('status')).code, 0);
    // Cleaning again finds nothing to do.
    const again = await a.run('clean', '--yes');
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /nothing to remove for this project/);
  } finally { a.cleanup(); b.cleanup(); }
});

test('NFR-07: on a terminal clean asks first: "yes" removes, anything else removes nothing', async () => {
  const h = makeHarness({ isTTY: true, answers: ['no', 'yes'], runner: undefined });
  try {
    const stateDir = stateDirOf(h);
    h.write('.arcfactory/project.json', JSON.stringify({ projectId: 'proj-cli', arcstackVersion: '1.2.3' }));
    const store = openRunStore(stateDir, h.clock);
    assert.ok(store.ok);
    store.value.append({ type: 'note', runId: 'r1', data: {} });
    const declined = await h.run('clean');
    assert.equal(declined.code, 1);
    assert.match(declined.out, /Remove these files\? Type "yes" to confirm/);
    assert.equal(existsSync(stateDir), true);
    const done = await h.run('clean');
    assert.equal(done.code, 0, done.err);
    assert.equal(existsSync(stateDir), false);
  } finally { h.cleanup(); }
});

test('NFR-07: clean refuses while a run holds the writer lock, and removes nothing', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', JSON.stringify({ projectId: 'proj-cli', arcstackVersion: '1.2.3' }));
    const stateDir = stateDirOf(h);
    const store = openRunStore(stateDir, h.clock);
    assert.ok(store.ok);
    store.value.append({ type: 'note', runId: 'r1', data: {} });
    const lock = store.value.acquireWriterLock({ runId: 'r1', owner: 'controller' });
    assert.ok(lock.ok);
    const r = await h.run('clean', '--yes');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: a run holds the writer lock \(owner "controller", run r1, pid \d+/);
    assert.match(r.err, /next: Wait for it to finish or cancel it, then run clean again\./);
    assert.equal(existsSync(stateDir), true);
    lock.value.release();
    assert.equal((await h.run('clean', '--yes')).code, 0);
    assert.equal(existsSync(stateDir), false);
  } finally { h.cleanup(); }
});

test('NFR-07: clean makes no model or network call, and rejects arguments it does not know', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', JSON.stringify({ projectId: 'proj-cli', arcstackVersion: '1.2.3' }));
    assert.equal((await h.run('clean', '--yes')).code, 0);
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
    assert.equal((await h.run('clean', '--everything')).code, 3);
    assert.equal((await h.run('clean', 'other-project')).code, 3);
  } finally { h.cleanup(); }
});
