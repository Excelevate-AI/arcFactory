import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopeViolations } from '../../src/workspace/index.ts';

test('paths under an allowed prefix are in scope; others are violations', () => {
  assert.deepEqual(scopeViolations(['src/a.ts', 'src/deep/b.ts', 'docs/x.md'], ['src/']), ['docs/x.md']);
});

test('a prefix matches whole path segments only', () => {
  assert.deepEqual(scopeViolations(['src/a.ts', 'srcfoo/a.ts', 'src'], ['src']), ['srcfoo/a.ts']);
});

test('an exact file entry allows only that file', () => {
  assert.deepEqual(scopeViolations(['package.json', 'package.json.bak', 'sub/package.json'], ['package.json']), ['package.json.bak', 'sub/package.json']);
});

test('* matches within one directory level; ** crosses directories', () => {
  assert.deepEqual(scopeViolations(['a.md', 'docs/b.md', 'docs/c.txt'], ['*.md']), ['docs/b.md', 'docs/c.txt']);
  assert.deepEqual(scopeViolations(['docs/b.md', 'docs/x/y/z.md', 'docs/c.txt', 'top.md'], ['docs/**/*.md']), ['docs/c.txt', 'top.md']);
  assert.deepEqual(scopeViolations(['a.ts', 'src/b.ts', 'src/x/c.ts', 'src/x/d.js'], ['**/*.ts']), ['src/x/d.js']);
  assert.deepEqual(scopeViolations(['src/lib/a.ts', 'src/b.ts', 'other/c.ts'], ['src/*/a.ts', 'src/b.ts']), ['other/c.ts']);
  assert.deepEqual(scopeViolations(['a', 'b/c', 'd/e/f'], ['**']), []);
});

test('regex metacharacters in globs and paths are literal', () => {
  assert.deepEqual(scopeViolations(['a+b.ts', 'aab.ts', 'x(1).ts'], ['a+b.ts', 'x(1).ts']), ['aab.ts']);
});

test('backslash paths are normalised on both sides', () => {
  assert.deepEqual(scopeViolations(['src\\a.ts', 'docs\\x.md'], ['src\\']), ['docs\\x.md']);
  assert.deepEqual(scopeViolations(['./src/a.ts', 'src//b.ts', 'src/./c.ts'], ['./src']), []);
});

test('.. is resolved: traversal that stays inside is judged by its real location', () => {
  assert.deepEqual(scopeViolations(['src/../docs/x.md', 'docs/../src/a.ts'], ['src/']), ['src/../docs/x.md']);
});

test('paths escaping the repo are always violations, even under ** or an empty-looking allow', () => {
  const escapes = ['../outside.txt', 'src/../../outside.txt', '/etc/passwd', 'C:\\Windows\\x', 'c:/x', '\\\\server\\share\\x', '..\\x'];
  assert.deepEqual(scopeViolations(escapes, ['**']), escapes);
  assert.deepEqual(scopeViolations(escapes, ['src/', '../', '/']), escapes);
});

test('the .git directory is never in scope', () => {
  assert.deepEqual(scopeViolations(['.git/config', '.GIT/hooks/pre-commit', 'sub/.git/x'], ['**']), ['.git/config', '.GIT/hooks/pre-commit', 'sub/.git/x']);
});

test('comparison is exact-case, not case-insensitive', () => {
  assert.deepEqual(scopeViolations(['Src/a.ts'], ['src/']), ['Src/a.ts']);
});

test('no allowed paths means everything is a violation; no changes means none', () => {
  assert.deepEqual(scopeViolations(['a.ts'], []), ['a.ts']);
  assert.deepEqual(scopeViolations([], ['src/']), []);
});

test('empty or root-ish allow entries grant nothing (fail closed)', () => {
  assert.deepEqual(scopeViolations(['a.ts'], ['', '.', './']), ['a.ts']);
});
