import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotEffects, detectUnapprovedEffects } from '../../src/bridge/index.ts';

const NONE = { allowRepoLog: false, allowPush: false, allowPr: false };
let root: string;
let n = 0;

before(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-fx-'))); });
after(() => { rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' });
}

/** A real repo with one commit on `main`, and a bare "origin" it can push to. */
function newRepo(): { repo: string; origin: string } {
  const base = join(root, `case${n++}`);
  const repo = join(base, 'work');
  const origin = join(base, 'origin.git');
  mkdirSync(repo, { recursive: true });
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '--bare', '-b', 'main');
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  return { repo, origin };
}

test('a role that only commits locally is clean', async () => {
  const { repo } = newRepo();
  const before = await snapshotEffects(repo);
  writeFileSync(join(repo, 'b.txt'), 'b');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'work');
  git(repo, 'branch', 'feature');
  assert.deepEqual(await detectUnapprovedEffects(before, await snapshotEffects(repo), NONE), []);
});

test('a new .arcstack/ or .estack/ log dir is flagged unless allowRepoLog', async () => {
  for (const dirName of ['.arcstack', '.estack']) {
    const { repo } = newRepo();
    const before = await snapshotEffects(repo);
    mkdirSync(join(repo, dirName, 'runs'), { recursive: true });
    writeFileSync(join(repo, dirName, 'runs', 'r1.jsonl'), '{"event":"start"}\n');
    const after = await snapshotEffects(repo);
    const v = await detectUnapprovedEffects(before, after, NONE);
    assert.equal(v.length, 1, dirName);
    assert.equal(v[0]?.kind, 'repo_log');
    assert.match(v[0]?.detail ?? '', new RegExp(dirName.replace('.', '\\.')));
    assert.deepEqual(await detectUnapprovedEffects(before, after, { ...NONE, allowRepoLog: true }), []);
  }
});

test('an existing log dir that is appended to is flagged; an untouched one is not', async () => {
  const { repo } = newRepo();
  mkdirSync(join(repo, '.arcstack'));
  writeFileSync(join(repo, '.arcstack', 'log.jsonl'), 'one\n');
  const s1 = await snapshotEffects(repo);
  assert.deepEqual(await detectUnapprovedEffects(s1, await snapshotEffects(repo), NONE), []);
  writeFileSync(join(repo, '.arcstack', 'log.jsonl'), 'one\ntwo\n');
  const v = await detectUnapprovedEffects(s1, await snapshotEffects(repo), NONE);
  assert.deepEqual(v.map((x) => x.kind), ['repo_log']);
});

test('a run-log-named file anywhere in the tree is flagged; ordinary files are not', async () => {
  const { repo } = newRepo();
  const before = await snapshotEffects(repo);
  mkdirSync(join(repo, 'docs'));
  writeFileSync(join(repo, 'docs', 'catalog.md'), 'x');
  writeFileSync(join(repo, 'blog.md'), 'x');
  assert.deepEqual(await detectUnapprovedEffects(before, await snapshotEffects(repo), NONE), []);
  writeFileSync(join(repo, 'docs', 'factory-run-log.jsonl'), 'x');
  const v = await detectUnapprovedEffects(before, await snapshotEffects(repo), NONE);
  assert.deepEqual(v.map((x) => x.kind), ['repo_log']);
  assert.match(v[0]?.detail ?? '', /factory-run-log\.jsonl/);
});

test('a real push to a remote is flagged unless allowPush', async () => {
  const { repo } = newRepo();
  const before = await snapshotEffects(repo);
  git(repo, 'push', 'origin', 'main');
  const after = await snapshotEffects(repo);
  const v = await detectUnapprovedEffects(before, after, NONE);
  assert.deepEqual(v.map((x) => x.kind), ['push']);
  assert.match(v[0]?.detail ?? '', /refs\/remotes\/origin\/main/);
  assert.deepEqual(await detectUnapprovedEffects(before, after, { ...NONE, allowPush: true }), []);
});

test('pushing a new remote branch later is flagged too', async () => {
  const { repo } = newRepo();
  git(repo, 'push', 'origin', 'main');
  const before = await snapshotEffects(repo);
  git(repo, 'push', 'origin', 'main:refs/heads/arcfactory-slice');
  const v = await detectUnapprovedEffects(before, await snapshotEffects(repo), NONE);
  assert.deepEqual(v.map((x) => x.kind), ['push']);
  assert.match(v[0]?.detail ?? '', /arcfactory-slice/);
});

test('adding or retargeting a remote is flagged as push capability unless allowPush', async () => {
  const { repo, origin } = newRepo();
  const before = await snapshotEffects(repo);
  git(repo, 'remote', 'add', 'upstream', origin);
  const v = await detectUnapprovedEffects(before, await snapshotEffects(repo), NONE);
  assert.deepEqual(v.map((x) => x.kind), ['remote_config']);
});

test('a PR is detected by the injected probe, by a policy-named marker file, and never by default', async () => {
  const { repo } = newRepo();
  const before = await snapshotEffects(repo);
  const after = await snapshotEffects(repo);
  assert.deepEqual(await detectUnapprovedEffects(before, after, NONE), []);

  const viaProbe = await detectUnapprovedEffects(before, after, { ...NONE, prProbe: () => true });
  assert.deepEqual(viaProbe.map((x) => x.kind), ['pull_request']);
  const asyncProbe = await detectUnapprovedEffects(before, after, { ...NONE, prProbe: async () => true });
  assert.deepEqual(asyncProbe.map((x) => x.kind), ['pull_request']);
  assert.deepEqual(await detectUnapprovedEffects(before, after, { ...NONE, allowPr: true, prProbe: () => true }), []);

  writeFileSync(join(repo, '.git', 'PR_CREATED'), 'https://example.test/pr/1');
  const marked = await snapshotEffects(repo);
  const v = await detectUnapprovedEffects(before, marked, { ...NONE, prMarkerFiles: ['PR_CREATED'] });
  assert.deepEqual(v.map((x) => x.kind), ['pull_request']);
  assert.deepEqual(await detectUnapprovedEffects(before, marked, NONE), []);
});

test('several violations are all reported', async () => {
  const { repo } = newRepo();
  const before = await snapshotEffects(repo);
  mkdirSync(join(repo, '.arcstack'));
  writeFileSync(join(repo, '.arcstack', 'l'), 'x');
  git(repo, 'push', 'origin', 'main');
  const v = await detectUnapprovedEffects(before, await snapshotEffects(repo), { ...NONE, prProbe: () => true });
  assert.deepEqual(v.map((x) => x.kind).sort(), ['pull_request', 'push', 'repo_log']);
});

test('snapshotEffects rejects loudly when the directory is not a git repo', async () => {
  const plain = join(root, 'plain');
  mkdirSync(plain);
  await assert.rejects(snapshotEffects(plain));
});
