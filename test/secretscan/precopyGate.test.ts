import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitRunnerFor, precopyGate, readCommitTree } from '../../src/secretscan/index.ts';
import type { GitOutput, GitRunner } from '../../src/secretscan/index.ts';
import { FAKE, git, repoWith, tempDir } from './helpers.ts';

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

test('returns ok with the pinned commit and the committed files when nothing is found', async (t) => {
  const repo = repoWith(t, { 'src/a.js': 'module.exports = 1;\n', 'README.md': '# hi\n' });
  const r = await precopyGate({ repo });
  assert.equal(r.verdict, 'ok');
  if (r.verdict !== 'ok') return;
  assert.equal(r.commit, git(repo, 'rev-parse', 'HEAD'));
  assert.match(r.commit, OID);
  assert.deepEqual(r.files.map((f) => f.path), ['README.md', 'src/a.js']);
  for (const f of r.files) assert.match(f.oid, OID);
  assert.equal(r.suppressed, 0);
});

test('blocks, names path, line and rule, and reports no raw secret, when a committed file has one', async (t) => {
  const secret = FAKE.anthropic();
  const repo = repoWith(t, { 'src/a.js': `const k = "${secret}";\n` });
  const r = await precopyGate({ repo });
  assert.equal(r.verdict, 'blocked');
  if (r.verdict !== 'blocked') return;
  assert.deepEqual(r.findings.map(({ path, line, ruleId }) => ({ path, line, ruleId })), [{ path: 'src/a.js', line: 1, ruleId: 'anthropic-api-key' }]);
  assert.match(r.reason, /pre-copy secret scan found 1 issue/);
  assert.equal(r.commit, git(repo, 'rev-parse', 'HEAD'));
  assert.ok(!JSON.stringify(r).includes(secret.slice(10)));
});

test('scans the committed bytes, not the working tree: an untracked .env and a later edit are not what is gated', async (t) => {
  const repo = repoWith(t, { '.gitignore': '.env\n', 'a.js': '1;\n' });
  writeFileSync(join(repo, '.env'), `ANTHROPIC_API_KEY=${FAKE.anthropic()}\n`);
  assert.equal((await precopyGate({ repo })).verdict, 'ok', 'ignored file never exported');
  writeFileSync(join(repo, 'a.js'), `k="${FAKE.githubClassic()}"\n`);
  assert.equal((await precopyGate({ repo })).verdict, 'ok', 'uncommitted edit is not in HEAD');
  git(repo, 'commit', '-qam', 'leak');
  assert.equal((await precopyGate({ repo })).verdict, 'blocked');
});

test('an earlier commit can be gated by ref, and a removed secret still blocks the commit that held it', async (t) => {
  const repo = repoWith(t, { 'k.txt': `${FAKE.githubClassic()}\n` });
  const leaky = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'k.txt'), 'clean\n');
  git(repo, 'commit', '-qam', 'remove');
  assert.equal((await precopyGate({ repo })).verdict, 'ok');
  const old = await precopyGate({ repo, ref: leaky });
  assert.equal(old.verdict, 'blocked');
});

test('export-ignore in .gitattributes cannot hide a file from the scan', async (t) => {
  const repo = repoWith(t, { '.gitattributes': 'secret.js export-ignore\n', 'secret.js': `k="${FAKE.stripeLive()}"\n` });
  const r = await precopyGate({ repo });
  assert.equal(r.verdict, 'blocked');
});

test('a secret in a CRLF file is found with the right line (committed bytes, no line-ending conversion)', async (t) => {
  const repo = repoWith(t, { 'a.txt': `one\r\ntwo\r\nk=${FAKE.stripeLive()}\r\n` });
  const r = await precopyGate({ repo });
  assert.equal(r.verdict, 'blocked');
  if (r.verdict === 'blocked') assert.equal(r.findings[0]!.line, 3);
});

test('honours the allowlist digest for exactly the accepted finding', async (t) => {
  const repo = repoWith(t, { 'fixtures/k.txt': `${FAKE.githubClassic()}\n` });
  const first = await precopyGate({ repo });
  if (first.verdict !== 'blocked') throw new Error('expected a finding');
  const second = await precopyGate({ repo, allowlist: first.findings.map((f) => f.digest) });
  assert.equal(second.verdict, 'ok');
  if (second.verdict === 'ok') assert.equal(second.suppressed, 1);
});

test('blocks a symlink and a submodule entry (not supported in a room snapshot)', async (t) => {
  const repo = repoWith(t, { 'a.txt': 'x\n' });
  const head = git(repo, 'rev-parse', 'HEAD');
  try { symlinkSync('a.txt', join(repo, 'link')); } catch { t.skip('cannot create a symlink on this host'); return; }
  git(repo, 'add', 'link');
  git(repo, 'commit', '-qm', 'link');
  const r = await precopyGate({ repo });
  assert.equal(r.verdict, 'blocked');
  if (r.verdict === 'blocked') assert.match(r.reason, /symlink: link/);
  git(repo, 'reset', '-q', '--hard', head);
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},sub`);
  git(repo, 'commit', '-qm', 'gitlink');
  const g = await precopyGate({ repo });
  assert.equal(g.verdict, 'blocked');
  if (g.verdict === 'blocked') assert.match(g.reason, /submodule: sub/);
});

test('fails closed, as blocked and never as an exception, on an unresolvable ref, a bad ref, a non-repository and an empty repository', async (t) => {
  const repo = repoWith(t, { 'a.txt': 'x\n' });
  for (const ref of ['no-such-branch', '--upload-pack=x', 'a b', '', '-x']) {
    const r = await precopyGate({ repo, ref });
    assert.equal(r.verdict, 'blocked', ref);
    assert.deepEqual(r.verdict === 'blocked' ? r.findings : null, [], ref);
  }
  const notRepo = tempDir(t);
  mkdirSync(join(notRepo, 'x'));
  assert.equal((await precopyGate({ repo: notRepo })).verdict, 'blocked');
  const empty = tempDir(t, 'af-empty-');
  git(empty, 'init', '-q');
  assert.equal((await precopyGate({ repo: empty })).verdict, 'blocked');
});

/** A fake git over an in-memory commit: rev-parse, ls-tree -l and cat-file --batch. Records the cat-file requests. */
function fakeGit(files: Array<{ path: string; content: string; listedSize?: number }>, over: Partial<Record<'rev' | 'tree' | 'cat', GitOutput>> = {}) {
  const commit = 'c'.repeat(40);
  const blobs = new Map<string, string>();
  const rows = files.map((f, i) => {
    const oid = (i + 1).toString(16).padStart(40, '0');
    blobs.set(oid, f.content);
    return `100644 blob ${oid} ${String(f.listedSize ?? Buffer.byteLength(f.content)).padStart(7)}\t${f.path}`;
  });
  const catCalls: string[][] = [];
  const run: GitRunner = async (args, input) => {
    const out = (stdout: string | Buffer, code = 0): GitOutput => ({ code, stdout: Buffer.from(stdout), stderr: '' });
    if (args[0] === 'rev-parse') return over.rev ?? out(`${commit}\n`);
    if (args[0] === 'ls-tree') return over.tree ?? out(rows.map((r) => `${r}\0`).join(''));
    if (args[0] === 'cat-file') {
      const oids = (input ?? '').split('\n').filter(Boolean);
      catCalls.push(oids);
      return over.cat ?? out(Buffer.concat(oids.map((o) => Buffer.concat([Buffer.from(`${o} blob ${Buffer.byteLength(blobs.get(o)!)}\n`), Buffer.from(blobs.get(o)!), Buffer.from('\n')]))));
    }
    return out('', 1);
  };
  return { run, catCalls, commit };
}

test('an oversized file is a finding and is never requested from git; the rest is still scanned', async () => {
  const g = fakeGit([{ path: 'big.bin', content: 'x', listedSize: 60 * 1024 * 1024 }, { path: 'ok.txt', content: `k=${FAKE.aws()}\n` }]);
  const r = await precopyGate({ repo: 'unused', git: g.run });
  assert.equal(r.verdict, 'blocked');
  if (r.verdict !== 'blocked') return;
  assert.deepEqual(r.findings.map((f) => [f.path, f.ruleId]), [['big.bin', 'unscannable-file'], ['ok.txt', 'aws-access-key-id']]);
  assert.deepEqual(g.catCalls.flat(), ['0000000000000000000000000000000000000002']);
});

test('blobs are read in bounded chunks and findings stay in path order across chunks', async () => {
  const mb = 40 * 1024 * 1024;
  const g = fakeGit([
    { path: 'a.txt', content: `k=${FAKE.githubClassic()}\n`, listedSize: mb },
    { path: 'b.txt', content: 'clean\n', listedSize: mb },
    { path: 'c.txt', content: `k=${FAKE.stripeLive()}\n`, listedSize: mb },
  ]);
  const r = await precopyGate({ repo: 'unused', git: g.run });
  assert.equal(r.verdict, 'blocked');
  if (r.verdict === 'blocked') assert.deepEqual(r.findings.map((f) => f.path), ['a.txt', 'c.txt']);
  assert.ok(g.catCalls.length >= 2, `${g.catCalls.length} cat-file calls`);
});

test('git failing, or returning something unparseable or short, blocks', async () => {
  const bad = (code: number | null, stdout = ''): GitOutput => ({ code, stdout: Buffer.from(stdout), stderr: 'boom\nsecond' });
  const files = [{ path: 'a.txt', content: 'x\n' }];
  const cases: Array<[string, Partial<Record<'rev' | 'tree' | 'cat', GitOutput>>, RegExp]> = [
    ['rev-parse fails', { rev: bad(128) }, /cannot resolve/],
    ['rev-parse gives a non-oid', { rev: bad(0, 'not-an-oid\n') }, /cannot resolve/],
    ['ls-tree fails', { tree: bad(1) }, /ls-tree failed: boom/],
    ['ls-tree garbage', { tree: bad(0, 'garbage\0') }, /unparseable/],
    ['cat-file fails', { cat: bad(1) }, /cat-file failed/],
    ['cat-file truncated', { cat: bad(0, `${'0'.repeat(39)}1 blob 99\nshort`) }, /truncated/],
    ['cat-file wrong header', { cat: bad(0, 'hello\n') }, /unexpected git cat-file header/],
    ['cat-file returns nothing', { cat: bad(0, '') }, /did not return blob/],
    ['git cannot start', { rev: bad(null) }, /cannot resolve/],
  ];
  for (const [name, over, re] of cases) {
    const r = await precopyGate({ repo: 'unused', git: fakeGit(files, over).run });
    assert.equal(r.verdict, 'blocked', name);
    if (r.verdict === 'blocked') assert.match(r.reason, re, name);
  }
});

test('a git runner that throws still gives blocked', async () => {
  const r = await precopyGate({ repo: 'unused', git: async () => { throw new Error('spawn failed'); } });
  assert.equal(r.verdict, 'blocked');
  if (r.verdict === 'blocked') assert.match(r.reason, /spawn failed/);
});

test('readCommitTree lists regular files sorted, with mode and size, and rejects a ref that is not a plain name', async (t) => {
  const repo = repoWith(t, { 'b.txt': 'bb', 'a/z.sh': '#!/bin/sh\n' });
  git(repo, 'update-index', '--chmod=+x', 'a/z.sh');
  git(repo, 'commit', '-qm', 'x');
  const tree = await readCommitTree(gitRunnerFor(repo), 'HEAD');
  assert.deepEqual(tree.entries.map((e) => [e.path, e.mode, e.size]), [['a/z.sh', 0o755, 10], ['b.txt', 0o644, 2]]);
  assert.deepEqual(tree.unsupported, []);
  await assert.rejects(readCommitTree(gitRunnerFor(repo), '--output=x'), /invalid git ref/);
});

test('is deterministic: the same commit gives the same verdict, findings and file list', async (t) => {
  const repo = repoWith(t, { 'a.js': `k="${FAKE.githubClassic()}"\n`, 'b.js': `k="${FAKE.aws()}"\n`, 'c.txt': 'ok\n' });
  const a = await precopyGate({ repo });
  const b = await precopyGate({ repo });
  assert.deepEqual(a, b);
  const clean = repoWith(t, { 'c.txt': 'ok\n', 'd.txt': 'ok\n' });
  assert.deepEqual(await precopyGate({ repo: clean }), await precopyGate({ repo: clean }));
});

test('works with the repository object format in use (SHA-1, or SHA-256 under GIT_DEFAULT_HASH): ids of either length are accepted', async (t) => {
  const repo = repoWith(t, { 'a.txt': 'x\n' });
  const fmt = git(repo, 'rev-parse', '--show-object-format');
  const r = await precopyGate({ repo });
  assert.equal(r.verdict, 'ok');
  if (r.verdict === 'ok') assert.equal(r.commit.length, fmt === 'sha256' ? 64 : 40);
});

test('an explicit SHA-1 and an explicit SHA-256 repository both gate, with 40 and 64 hex commit and blob ids', async (t) => {
  const secret = FAKE.githubClassic();
  for (const [fmt, len] of [['sha1', 40], ['sha256', 64]] as const) {
    const repo = repoWith(t, { 'a.txt': 'x\n' }, fmt);
    const ok = await precopyGate({ repo });
    assert.equal(ok.verdict, 'ok', fmt);
    if (ok.verdict === 'ok') {
      assert.equal(ok.commit.length, len);
      assert.equal(ok.files[0]!.oid.length, len);
    }
    writeFileSync(join(repo, 'k.txt'), `${secret}\n`);
    git(repo, 'add', 'k.txt');
    git(repo, 'commit', '-qm', 'leak');
    const blocked = await precopyGate({ repo });
    assert.equal(blocked.verdict, 'blocked', fmt);
    if (blocked.verdict === 'blocked') assert.deepEqual(blocked.findings.map((f) => f.ruleId), ['github-token']);
  }
});
