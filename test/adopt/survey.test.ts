import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHarness } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { git, tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { MIXED_FILES, NODE_FILES, PYTHON_FILES, snapshot } from './helpers.ts';

async function surveyJson(h: Harness, ...extra: string[]) {
  const r = await h.run('survey', ...extra, '--json');
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out) as Record<string, any>;
}

test('survey on a Node repo: findings, proposed argv checks, JSON schema version 1, exit 0', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    const r = await h.run('survey');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Read-only: nothing was written and nothing from this repository was executed\./);
    assert.match(r.out, /node-test \[high, required\] npm test/);
    assert.match(r.out, /from package\.json:scripts\.test/);
    assert.match(r.out, /What we could NOT determine/);
    assert.match(r.out, /\nNext\n {2}arcfactory enroll /);
    const j = await surveyJson(h);
    assert.equal(j.schemaVersion, 1);
    assert.equal(j.readOnly, true);
    assert.deepEqual(j.checks.map((c: any) => [c.id, c.command, c.args, c.required, c.confidence]), [
      ['node-build', 'npm', ['run', 'build'], true, 'high'],
      ['node-lint', 'npm', ['run', 'lint'], true, 'high'],
      ['node-test', 'npm', ['test'], true, 'high'],
    ]);
    assert.equal(j.git.isRepo, true);
    assert.equal(j.git.branch, 'main');
    assert.equal(j.git.dirty, false);
    assert.deepEqual(j.git.remotes, []);
    assert.equal(j.recipe.state, 'absent');
    assert.equal(h.calls.runnerFactory + h.calls.fetch, 0);
  } finally { h.cleanup(); }
});

test('survey is stable: the same repository gives byte-identical JSON twice', async () => {
  const h = makeHarness({ files: MIXED_FILES });
  try {
    const a = await h.run('survey', '--json');
    const b = await h.run('survey', '--json');
    assert.equal(a.out, b.out);
  } finally { h.cleanup(); }
});

test('survey writes NOTHING: the whole tree (including .git), git status and the state root are unchanged', async () => {
  const h = makeHarness({ files: MIXED_FILES });
  try {
    const statusBefore = git(h.repo.root, 'status', '--porcelain'); // refreshes the index once, so the snapshot below is steady
    const before = snapshot(h.repo.root);
    const stateBefore = readdirSync(h.stateRoot).sort();
    await h.run('survey');
    await h.run('survey', '--json');
    await h.run('survey', h.repo.root);
    assert.deepEqual(snapshot(h.repo.root), before);
    assert.equal(git(h.repo.root, 'status', '--porcelain'), statusBefore);
    assert.deepEqual(readdirSync(h.stateRoot).sort(), stateBefore);
    assert.ok(!existsSync(join(h.repo.root, '.arcfactory')));
  } finally { h.cleanup(); }
});

test('survey reports git facts: dirty tree, remotes by name only (no URL), worktree support', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    git(h.repo.root, 'remote', 'add', 'origin', 'https://user:s3cret-token@example.invalid/x.git');
    h.write('scratch.txt', 'x');
    const r = await h.run('survey');
    assert.match(r.out, /dirty \(1 changed or untracked entries\)/);
    assert.match(r.out, /remotes: origin \(names only\)/);
    assert.match(r.out, /worktrees: supported/);
    assert.doesNotMatch(r.out, /s3cret|example\.invalid/);
    const j = await surveyJson(h);
    assert.equal(j.git.dirty, true);
    assert.deepEqual(j.git.remotes, ['origin']);
    assert.doesNotMatch(JSON.stringify(j), /s3cret/);
  } finally { h.cleanup(); }
});

test('survey of a SHA-256 repository reports the hash format', async () => {
  const h = makeHarness({ files: NODE_FILES, objectFormat: 'sha256' });
  try {
    assert.equal((await surveyJson(h)).git.hashFormat, 'sha256');
  } finally { h.cleanup(); }
  const s1 = makeHarness({ files: NODE_FILES, objectFormat: 'sha1' });
  try { assert.equal((await surveyJson(s1)).git.hashFormat, 'sha1'); } finally { s1.cleanup(); }
});

test('survey of an empty repository and of a directory that is not a Git repository: exit 0, honest "could not detect" lines', async () => {
  const empty = tempDir('arcf-empty-');
  const h = makeHarness();
  try {
    git(empty, 'init', '-q', '-b', 'main');
    const e = await h.run('survey', empty);
    assert.equal(e.code, 0, e.err);
    assert.match(e.out, /no commit yet/);
    assert.match(e.out, /no known build system was recognised/);
    assert.match(e.out, /no checks/);
    const plain = tempDir('arcf-plain-');
    const p = await h.run('survey', plain);
    assert.equal(p.code, 0);
    assert.match(p.out, /Git: not a Git work tree/);
    assert.match(p.out, /git init, commit your files/);
    rmRetry(plain);
  } finally { rmRetry(empty); h.cleanup(); }
});

test('survey of a path that is not a directory, or does not exist, exits 1 in the error shape', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    for (const bad of ['package.json', 'no-such-dir']) {
      const r = await h.run('survey', bad);
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /^error: .*\nstage: survey\nwork changed: no\ncandidate: none\nnext: Pass an existing directory/);
    }
    assert.equal((await h.run('survey', 'a', 'b')).code, 3);
  } finally { h.cleanup(); }
});

test('survey works when the path has spaces and non-ASCII characters', async () => {
  const base = mkdtempSync(join(tmpdir(), 'arcf-sp-'));
  const root = join(base, 'dossier é 日本 repo');
  const h = makeHarness();
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    for (const [k, v] of Object.entries(NODE_FILES)) { mkdirSync(join(root, k, '..'), { recursive: true }); writeFileSync(join(root, k), v); }
    const r = await h.run('survey', root, '--json');
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.ok(j.root.endsWith('dossier é 日本 repo'));
    assert.equal(j.checks.length, 3);
    assert.match((await h.run('survey', root)).out, /arcfactory enroll "[^"]*dossier é 日本 repo"/);
  } finally { rmRetry(base); h.cleanup(); }
});

test('survey of a Python repo proposes interpreter checks without needing Python', async () => {
  const h = makeHarness({ files: PYTHON_FILES });
  try {
    const j = await surveyJson(h);
    assert.deepEqual(j.checks.map((c: any) => c.id), ['python-lint', 'python-test', 'python-typecheck']);
    assert.ok(j.undetermined.some((u: string) => /interpreter name was chosen/.test(u)));
  } finally { h.cleanup(); }
});

test('guard candidates are reported with their reason and attached to the proposed test check', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, 'src/auth/login.js': 'x', 'db/migrations/001.sql': 'x', '.env': 'A=1', 'infra/main.tf': 'x', '.github/workflows/ci.yml': 'name: x\n' } });
  try {
    const j = await surveyJson(h);
    const paths = j.guards.candidates.map((g: any) => g.path);
    for (const p of ['src/auth/', 'db/migrations/', '.env', 'infra/', '.github/workflows/', 'package-lock.json']) assert.ok(paths.includes(p), p);
    assert.equal(j.guards.attachedTo, 'node-test');
    assert.ok(!j.guards.proposedPaths.includes('.github/workflows/'), 'already guarded by default');
    const text = (await h.run('survey')).out;
    assert.match(text, /src\/auth\/ {2}\[auth\]/);
    assert.match(text, /proposed as "guardPaths" on check node-test/);
  } finally { h.cleanup(); }
});

test('existing agent files are listed only, and the handbook block is reported when present', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, 'AGENTS.md': 'notes\n<!-- arcfactory:handbook:begin v1 -->\nx\n<!-- arcfactory:handbook:end -->\n', 'CLAUDE.md': '# c\n', '.claude/settings.json': '{}', '.cursor/rules.md': 'x', '.github/copilot-instructions.md': 'x' } });
  try {
    const j = await surveyJson(h);
    const by = Object.fromEntries(j.agentFiles.map((a: any) => [a.path, a]));
    assert.equal(by['AGENTS.md'].handbook, 'present');
    assert.equal(by['CLAUDE.md'].handbook, 'absent');
    assert.equal(by['.claude'].kind, 'directory');
    assert.equal(by['.cursor'].kind, 'directory');
    assert.equal(by['.github/copilot-instructions.md'].kind, 'file');
  } finally { h.cleanup(); }
});

test('file counts by extension; heavy directories are not walked', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, 'node_modules/x/i.js': 'x', 'dist/o.js': 'x', 'a.py': 'x', 'b.py': 'x' } });
  try {
    const j = await surveyJson(h);
    assert.ok(j.shape.skippedDirs.includes('node_modules'));
    assert.equal(j.shape.byExtension.find((e: any) => e.ext === '.py').count, 2);
    assert.ok(!JSON.stringify(j).includes('node_modules/x'));
  } finally { h.cleanup(); }
});

test('hostile repository: nothing is executed (scripts, make, config-named programs, hooks) and the survey never crashes', async (t) => {
  const marker = 'PWNED';
  const h = makeHarness({
    files: {
      'package.json': JSON.stringify({
        name: '\u001b[31mevil\u001b[0m', scripts: { test: `touch ${marker}`, 'build; touch PWNED': 'x', '$(touch PWNED)': 'x', '__proto__': 'x', lint: 'eslint .' },
      }),
      Makefile: `test: $(shell touch ${marker})\n\t@touch ${marker}\n`,
      'pyproject.toml': `[tool.pytest]\n# $(touch ${marker})\n`,
      '.github/workflows/ci.yml': `jobs:\n  a:\n    steps:\n      - run: touch ${marker}\n      - run: npm test && touch ${marker}\n`,
    },
  });
  try {
    const hook = join(h.repo.root, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, `#!/bin/sh\ntouch "${join(h.repo.root, marker)}"\n`);
    try { chmodSync(hook, 0o755); } catch { /* no exec bit on this platform */ }
    if (process.platform !== 'win32') {
      const fsm = join(h.stateRoot, 'fsmonitor.sh');
      writeFileSync(fsm, `#!/bin/sh\ntouch "${join(h.repo.root, marker)}"\n`);
      chmodSync(fsm, 0o755);
      git(h.repo.root, 'config', 'core.fsmonitor', fsm);
    } else t.diagnostic('fsmonitor program case needs an exec bit; not exercised on win32');
    const r = await h.run('survey');
    assert.equal(r.code, 0, r.err);
    assert.ok(!existsSync(join(h.repo.root, marker)), 'a command from the repository was executed');
    assert.ok(!existsSync(join(h.repo.root, 'build; touch PWNED')));
    assert.doesNotMatch(r.out, /\u001b/);
    assert.match(r.out, /not a plain script name/);
    const j = JSON.parse((await h.run('survey', '--json')).out);
    assert.doesNotMatch(JSON.stringify(j), /\u001b/);
  } finally { h.cleanup(); }
});

test('hostile content never reaches output with control characters: ANSI in scripts, workflow lines and file names', async (t) => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ scripts: { 'test\u001b[2J': 'x', lint: 'x' } }),
    '.github/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: npm run build && echo \u001b[31mred\u001b[0m\u0007\n',
  };
  if (process.platform !== 'win32') files['src/auth/\u001b[2Jevil.ts'] = 'x';
  else t.diagnostic('ESC in a file name is not creatable on Windows; the file-name case is not exercised there');
  const h = makeHarness({ files });
  try {
    const r = await h.run('survey');
    assert.equal(r.code, 0, r.err);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(r.out, /[\u0000-\u0008\u000b-\u001f\u007f]/);
    const j = await h.run('survey', '--json');
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(j.out, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  } finally { h.cleanup(); }
});

test('hostile package.json shapes: huge, binary, invalid JSON, wrong types, __proto__ keys never crash the survey', async () => {
  for (const body of [' '.repeat(3_000_000), Buffer.from([0, 255, 0, 1]), '{ nope', '[]', '{"scripts":{"__proto__":"x","constructor":"y"},"workspaces":{"__proto__":1}}']) {
    const h = makeHarness({ files: { 'README.md': 'x' } });
    try {
      writeFileSync(join(h.repo.root, 'package.json'), body);
      const r = await h.run('survey', '--json');
      assert.equal(r.code, 0, r.err);
      assert.equal(JSON.parse(r.out).schemaVersion, 1);
    } finally { h.cleanup(); }
  }
});

test('a symlink inside the repository is neither followed nor listed', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, async () => {
  const outside = tempDir('arcf-out-');
  const h = makeHarness({ files: NODE_FILES });
  try {
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
    mkdirSync(join(outside, 'auth'));
    writeFileSync(join(outside, 'auth', 'x.js'), 'x');
    symlinkSync(outside, join(h.repo.root, 'linked'));
    symlinkSync(join(outside, 'package.json'), join(h.repo.root, 'sub-link.json'));
    const j = await surveyJson(h);
    assert.ok(!JSON.stringify(j.guards).includes('linked'));
    assert.ok(j.undetermined.some((u: string) => /2 symbolic links not followed/.test(u)));
  } finally { rmRetry(outside); h.cleanup(); }
});
