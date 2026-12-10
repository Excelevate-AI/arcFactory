import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { globToRegExp, parseUnifiedDiff, screenDiff, screenPaths } from '../../src/riskscreen/index.ts';
import { rmRetry } from '../rm-retry.ts';

/** Minimal git-style diff for one modified file. */
const mod = (path: string, added = 1, removed = 0) =>
  [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed} +1,${added} @@`,
    ...Array.from({ length: removed }, (_, i) => `-old ${i}`),
    ...Array.from({ length: added }, (_, i) => `+new ${i}`),
  ].join('\n');

const rename = (from: string, to: string) => [`diff --git a/${from} b/${to}`, 'similarity index 100%', `rename from ${from}`, `rename to ${to}`].join('\n');

/** What git prints for a modified file whose name holds a space: the ---/+++ lines end in a tab. */
const spaced = (path: string) => [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}\t`, `+++ b/${path}\t`, '@@ -1 +1 @@', '-a', '+b'].join('\n');

test('whitespace separates words in a sensitive file name: these are High', () => {
  for (const path of ['src/auth helper.js', 'src/my auth.js', 'src/Login Page.tsx', 'lib/the payments/total.ts', 'app/user session store.js', 'src/api keys.js']) {
    const r = screenDiff(spaced(path));
    assert.equal(r.level, 'High', `${path}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(`auth, crypto, proxy, payments, or database path: ${path}`), path);
  }
  assert.equal(screenDiff(spaced('src/auth helper.js')).level, 'High', 'a non-breaking space separates words too');
});

test('control: a name that only contains a sensitive word inside another word stays Normal', () => {
  for (const path of ['src/hello world.js', 'src/monkey business.js', 'src/blog index.js']) assert.equal(screenDiff(spaced(path)).level, 'Normal', path);
});

test('parseUnifiedDiff extracts paths, statuses and line counts', () => {
  const files = parseUnifiedDiff([mod('src/a.ts', 3, 2), rename('old/x.md', 'new/x.md')].join('\n'));
  assert.deepEqual(files.map((f) => [f.oldPath, f.newPath, f.status, f.added, f.deleted, f.binary]), [
    ['src/a.ts', 'src/a.ts', 'modified', 3, 2, false],
    ['old/x.md', 'new/x.md', 'renamed', 0, 0, false],
  ]);
});

test('parseUnifiedDiff decodes git C-quoted paths with spaces and non-ASCII', () => {
  const d = ['diff --git "a/docs/my file \\303\\251.md" "b/docs/my file \\303\\251.md"', 'index 1..2 100644', '--- "a/docs/my file \\303\\251.md"', '+++ "b/docs/my file \\303\\251.md"', '@@ -0,0 +1 @@', '+x'].join('\n');
  const f = parseUnifiedDiff(d)[0]!;
  assert.equal(f.oldPath, 'docs/my file é.md');
  assert.equal(f.newPath, 'docs/my file é.md');
});

test('parseUnifiedDiff drops the tab git appends to the ---/+++ lines of a path with a space', () => {
  const d = ['diff --git a/docs/My Notes.md b/docs/My Notes.md', 'index 1111111..2222222 100644', '--- a/docs/My Notes.md\t', '+++ b/docs/My Notes.md\t', '@@ -0,0 +1 @@', '+x'].join('\n');
  assert.equal(parseUnifiedDiff(d)[0]!.newPath, 'docs/My Notes.md');
  assert.equal(screenDiff(d).level, 'Low');
});

test('parseUnifiedDiff handles added and deleted files through /dev/null', () => {
  const add = ['diff --git a/n.txt b/n.txt', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/n.txt', '@@ -0,0 +1 @@', '+hi'].join('\n');
  const del = ['diff --git a/g.txt b/g.txt', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/g.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye'].join('\n');
  assert.deepEqual(parseUnifiedDiff(`${add}\n${del}`).map((f) => [f.status, f.oldPath, f.newPath]), [['added', null, 'n.txt'], ['deleted', 'g.txt', null]]);
});

test('Low: docs and plain text only', () => {
  const r = screenDiff([mod('README.md'), mod('docs/guide/setup.md'), mod('LICENSE'), mod('CHANGELOG.md'), mod('notes.txt')].join('\n'));
  assert.equal(r.level, 'Low');
  assert.equal(r.requiresOwnerApproval, false);
  assert.deepEqual(r.reasons, ['documentation and plain text only']);
});

test('Low: an empty patch, with the reason said', () => {
  const r = screenDiff('');
  assert.equal(r.level, 'Low');
  assert.deepEqual(r.reasons, ['no changes']);
  assert.deepEqual(r.totals, { files: 0, changedLines: 0 });
});

test('Normal: ordinary source code, and it does not need the owner', () => {
  const r = screenDiff([mod('src/app/util.ts', 10, 2), mod('README.md')].join('\n'));
  assert.equal(r.level, 'Normal');
  assert.equal(r.requiresOwnerApproval, false);
  assert.deepEqual(r.reasons, ['ordinary source changes, no high-risk trigger']);
});

const HIGH_PATHS = [
  'src/auth/session.ts', 'app/login/page.tsx', 'lib/oauth-client.js', 'server/signin.py', 'src/crypto/aes.ts', 'src/proxy/relay.ts',
  'billing/invoice.ts', 'src/payments/charge.ts', 'db/schema.prisma', 'migrations/0001_init.sql', 'queries/report.sql',
  'package.json', 'apps/web/package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'pyproject.toml',
  'requirements.txt', 'requirements-dev.txt', 'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'Dockerfile',
  'docker/Dockerfile.prod', 'docker-compose.yml', '.github/workflows/ci.yml', 'scripts/deploy.ps1', 'scripts/build.sh',
  'Makefile', 'tsconfig.json', 'tsconfig.build.json', 'vitest.config.ts', 'eslint.config.js', 'checks/lint.json',
  'hidden-tests/t1.test.ts', '.arcfactory/project.json', '.git/config', '.githooks/pre-commit',
];

for (const p of HIGH_PATHS) {
  test(`High: touching ${p}, with the path in the reasons and owner approval required`, () => {
    const r = screenDiff(mod(p));
    assert.equal(r.level, 'High');
    assert.equal(r.requiresOwnerApproval, true);
    assert.ok(r.reasons.join(' ').includes(p), r.reasons.join('; '));
  });
}

test('High: renaming a High path to a docs path cannot downgrade (the old path counts)', () => {
  assert.equal(screenDiff(rename('src/auth/login.ts', 'docs/login.md')).level, 'High');
});

test('High: copying from a High path counts both paths', () => {
  const d = ['diff --git a/package.json b/notes.txt', 'similarity index 90%', 'copy from package.json', 'copy to notes.txt'].join('\n');
  assert.equal(screenDiff(d).level, 'High');
});

test('Normal, not Low: renaming code to a .md file', () => {
  assert.equal(screenDiff(rename('src/a.ts', 'docs/a.md')).level, 'Normal');
});

test('High: a binary change, a symlink, an executable bit, a new executable', () => {
  const cases: Array<[string, string]> = [
    ['binary diff', ['diff --git a/img.png b/img.png', 'index 1..2 100644', 'Binary files a/img.png and b/img.png differ'].join('\n')],
    ['GIT binary patch', ['diff --git a/a.md b/a.md', 'index 1..2 100644', 'GIT binary patch', 'literal 5', 'zcmXp'].join('\n')],
    ['new symlink', ['diff --git a/l.md b/l.md', 'new file mode 120000', 'index 0..1', '--- /dev/null', '+++ b/l.md', '@@ -0,0 +1 @@', '+/etc/passwd'].join('\n')],
    ['mode change to symlink', ['diff --git a/x.md b/x.md', 'old mode 100644', 'new mode 120000'].join('\n')],
    ['gitlink', ['diff --git a/sub b/sub', 'new file mode 160000', 'index 0..1', '--- /dev/null', '+++ b/sub', '@@ -0,0 +1 @@', '+Subproject commit 1111111111111111111111111111111111111111'].join('\n')],
    ['executable bit', ['diff --git a/run.md b/run.md', 'old mode 100644', 'new mode 100755'].join('\n')],
    ['executable bit removed', ['diff --git a/run.md b/run.md', 'old mode 100755', 'new mode 100644'].join('\n')],
    ['new executable file', ['diff --git a/t.txt b/t.txt', 'new file mode 100755', 'index 0..1', '--- /dev/null', '+++ b/t.txt', '@@ -0,0 +1 @@', '+x'].join('\n')],
  ];
  for (const [name, d] of cases) {
    const r = screenDiff(d);
    assert.equal(r.level, 'High', name);
    assert.ok(r.reasons.length >= 1 && r.requiresOwnerApproval, name);
  }
});

test('High: more than 40 files, even if all docs; exactly 40 is fine', () => {
  const r = screenDiff(Array.from({ length: 41 }, (_, i) => mod(`docs/p${i}.md`)).join('\n'));
  assert.equal(r.level, 'High');
  assert.equal(r.totals.files, 41);
  assert.ok(r.reasons.includes('patch touches 41 files (> 40)'));
  assert.equal(screenDiff(Array.from({ length: 40 }, (_, i) => mod(`docs/p${i}.md`)).join('\n')).level, 'Low');
});

test('High: more than 1,500 changed lines; exactly 1,500 is fine', () => {
  assert.equal(screenDiff(mod('src/big.ts', 1000, 501)).level, 'High');
  assert.equal(screenDiff(mod('src/big.ts', 1000, 500)).level, 'Normal');
  assert.equal(screenDiff(mod('src/big.ts', 10, 0), { maxChangedLines: 5 }).level, 'High');
});

test('paths match case-insensitively (case-insensitive file systems)', () => {
  assert.equal(screenDiff(mod('SRC/AUTH/Login.TS')).level, 'High');
  assert.equal(screenDiff(mod('.GitHub/Workflows/ci.yml')).level, 'High');
});

test('a Windows-style path with backslashes still matches the auth rule, and is itself a reason', () => {
  const r = screenDiff(mod('src\\auth\\x.ts'));
  assert.equal(r.level, 'High');
  assert.ok(r.reasons.some((x) => x.startsWith('path contains a backslash or control character')));
  assert.ok(r.reasons.some((x) => x.startsWith('auth, crypto')));
});

test('the owner globs escalate to High but never downgrade a built-in High path', () => {
  assert.equal(screenDiff(mod('src/feature/flags.ts'), { highGlobs: ['src/feature/**'] }).level, 'High');
  assert.equal(screenDiff(mod('README.md'), { highGlobs: ['**/*.md'] }).level, 'High');
  assert.equal(screenDiff(mod('package.json'), { highGlobs: [] }).level, 'High');
  assert.ok(screenDiff(mod('src/feature/flags.ts'), { highGlobs: ['src/feature/**'] }).reasons[0]!.startsWith('policy riskHighGlobs "src/feature/**"'));
});

test('an owner glob that is not a valid glob is not dropped: it makes the screen High and says so', () => {
  const r = screenDiff(mod('src/a.ts'), { highGlobs: ['src/{a,b'] });
  assert.equal(r.level, 'High');
  assert.ok(r.reasons[0]!.includes('is not a valid glob'));
  assert.throws(() => globToRegExp('x/{a,b'), RangeError);
});

test('fails closed to High on an unparseable diff, and on diff text with no file header', () => {
  const r = screenDiff('diff --git garbage\n+++ nonsense\n');
  assert.equal(r.level, 'High');
  assert.equal(r.requiresOwnerApproval, true);
  assert.match(r.reasons.join(' '), /unparseable/i);
  assert.equal(screenDiff('@@ -1 +1 @@\n-a\n+b\n').level, 'High');
  assert.equal(screenDiff('diff --git a/x b/x\n@@ -1,3 +1,3 @@\n a\n').level, 'High', 'a hunk that ends early');
});

test('summarizes dependency manifest and lockfile changes for the approval gate', () => {
  const d = [
    'diff --git a/package.json b/package.json', 'index 1..2 100644', '--- a/package.json', '+++ b/package.json', '@@ -3,3 +3,4 @@',
    '   "dependencies": {', '-    "left-pad": "1.0.0"', '+    "left-pad": "1.3.0",', '+    "evil-pkg": "^9.9.9"', '   }',
    mod('requirements.txt', 1, 0),
    mod('src/a.ts'),
  ].join('\n');
  const r = screenDiff(d);
  assert.equal(r.level, 'High');
  assert.deepEqual(r.dependencyChanges, [
    { file: 'package.json', ecosystem: 'node', added: ['"left-pad": "1.3.0",', '"evil-pkg": "^9.9.9"'], removed: ['"left-pad": "1.0.0"'], truncated: false },
    { file: 'requirements.txt', ecosystem: 'python', added: ['new 0'], removed: [], truncated: false },
  ]);
  assert.match(r.dependencyDigest!, /^[0-9a-f]{64}$/);
  assert.notEqual(screenDiff(d.replace('^9.9.9', '^9.9.8')).dependencyDigest, r.dependencyDigest, 'the digest is bound to the content');
  assert.equal(screenDiff(d).dependencyDigest, r.dependencyDigest);
});

test('reports no dependency changes (and no digest) for ordinary patches; a binary lockfile diff without patch data has no digest', () => {
  const r = screenDiff(mod('src/a.ts'));
  assert.deepEqual(r.dependencyChanges, []);
  assert.equal(r.dependencyDigest, null);
  const bin = screenDiff(['diff --git a/bun.lockb b/bun.lockb', 'index 1..2 100644', 'Binary files a/bun.lockb and b/bun.lockb differ'].join('\n'));
  assert.equal(bin.dependencyDigest, null);
  assert.equal(bin.dependencyChanges.length, 1);
});

test('SHA-256 repositories: 64-hex index lines and CRLF diff text parse, and the answer does not change', () => {
  const h = (c: string) => c.repeat(64);
  const sha256 = mod('src/auth/x.ts').replace('index 1111111..2222222', `index ${h('1')}..${h('2')}`);
  assert.equal(screenDiff(sha256).level, 'High');
  const normal = mod('src/util.ts').replace('index 1111111..2222222', `index ${h('a')}..${h('b')}`);
  assert.equal(screenDiff(normal).level, 'Normal');
  assert.deepEqual(screenDiff(normal.replace(/\n/g, '\r\n')).reasons, screenDiff(normal).reasons);
  assert.equal(screenDiff(`${mod('docs/a.md')}\n`.replace(/\n/g, '\r\n')).level, 'Low');
});

test('is deterministic: the same diff always gives the same result, and reasons come out in file order', () => {
  const d = [mod('src/b/auth.ts'), mod('package.json'), mod('src/a.ts'), mod('Dockerfile')].join('\n');
  const a = screenDiff(d);
  assert.deepEqual(screenDiff(d), a);
  assert.deepEqual(a.reasons.map((r) => r.split(': ')[1]), ['src/b/auth.ts', 'package.json', 'Dockerfile']);
});

/** The real `git diff --binary` of a real repository is what this parses in use. */
test('parses and screens a real git diff, in whatever object format git is using', (t) => {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-risk-')));
  t.after(() => rmRetry(repo));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  const put = (p: string, c: string | Buffer) => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), c); };
  put('README.md', 'one\n');
  put('src/util.ts', 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  put('README.md', 'one\ntwo\n');
  put('src/util.ts', 'export const a = 2;\n');
  git('add', '-A');
  assert.equal(screenDiff(git('diff', '--cached', '--binary')).level, 'Normal');
  git('reset', '-q', '--hard');
  put('docs/my notes.md', 'x\n');
  put('image.bin', Buffer.from([0, 1, 2, 3, 255]));
  git('add', '-A');
  const diff = git('diff', '--cached', '--binary');
  const r = screenDiff(diff);
  assert.equal(r.level, 'High');
  assert.ok(r.reasons.some((x) => x.startsWith('binary change: image.bin')), r.reasons.join('; '));
  assert.deepEqual(r.files.map((f) => f.newPath), ['docs/my notes.md', 'image.bin']);
});

test('screenPaths: Low for docs only, Normal for source, High for the same paths screenDiff calls High', () => {
  const low = screenPaths(['README.md', 'docs/a.md']);
  assert.equal(low.level, 'Low');
  assert.equal(low.requiresOwnerApproval, false);
  assert.equal(screenPaths(['src/a.ts', 'README.md']).level, 'Normal');
  assert.equal(screenPaths([]).level, 'Low');
  assert.deepEqual(screenPaths([]).reasons, ['no changes']);
  for (const p of HIGH_PATHS) {
    const r = screenPaths([p]);
    assert.equal(r.level, 'High', p);
    assert.equal(r.requiresOwnerApproval, true);
    assert.ok(r.reasons.join(' ').includes(p), p);
  }
});

test('screenPaths: file count, owner globs, bad globs, duplicates and input order', () => {
  assert.equal(screenPaths(Array.from({ length: 41 }, (_, i) => `docs/p${i}.md`)).level, 'High');
  assert.equal(screenPaths(Array.from({ length: 40 }, (_, i) => `docs/p${i}.md`)).level, 'Low');
  assert.equal(screenPaths(['src/feature/x.ts'], { highGlobs: ['src/feature/**'] }).level, 'High');
  assert.equal(screenPaths(['src/x.ts'], { highGlobs: ['src/{x'] }).level, 'High');
  assert.equal(screenPaths(['src/a.ts', 'src/a.ts']).totals.files, 1);
  const ps = ['src/b/auth.ts', 'package.json', 'src/a.ts'];
  assert.deepEqual(screenPaths(ps), screenPaths([...ps].reverse()));
});
