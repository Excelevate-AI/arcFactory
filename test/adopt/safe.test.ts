import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanText, readCapped, scrubDeep, walkRepo } from '../../src/adopt/safe.ts';
import { tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

test('cleanText removes ANSI sequences and makes every other control character visible', () => {
  assert.equal(cleanText('\u001b[31mred\u001b[0m'), 'red');
  assert.equal(cleanText('a\u001b]0;title\u0007b'), 'ab');
  assert.equal(cleanText('line1\nline2\u0000x'), 'line1\\nline2\\x00x');
  assert.equal(cleanText('‮evil'), '\\u202eevil');
});

test('scrubDeep cleans every string, in keys and values, without mutating its input', () => {
  const input = { 'k\u001b[1m': ['\u001b[2Jhi', { n: 1, s: 'a\nb' }] };
  const out = scrubDeep(input) as Record<string, unknown>;
  assert.deepEqual(out, { k: ['hi', { n: 1, s: 'a\\nb' }] });
  assert.equal(Object.keys(input)[0], 'k\u001b[1m');
});

test('walkRepo skips heavy directories and reports a cap honestly', () => {
  const root = tempDir('arcf-walk-');
  try {
    for (const f of ['a.ts', 'src/b.py', 'node_modules/x/y.js', '.git/config', 'dist/o.js', 'vendor/v.go', 'target/t.rs', '.venv/p.py', '__pycache__/c.pyc', 'build/b.js']) {
      mkdirSync(join(root, f, '..'), { recursive: true });
      writeFileSync(join(root, f), 'x');
    }
    const w = walkRepo(root, { maxFiles: 100 });
    assert.deepEqual(w.files.map((f) => f.path).sort(), ['a.ts', 'src/b.py']);
    assert.equal(w.truncated, false);
    assert.deepEqual(w.skippedDirs.sort(), ['.git', '.venv', '__pycache__', 'build', 'dist', 'node_modules', 'target', 'vendor']);
    const capped = walkRepo(root, { maxFiles: 1 });
    assert.equal(capped.files.length, 1);
    assert.equal(capped.truncated, true);
  } finally { rmRetry(root); }
});

test('walkRepo never follows or lists symlinks', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, () => {
  const root = tempDir('arcf-walk-');
  try {
    writeFileSync(join(root, 'a.ts'), 'x');
    const outside = tempDir('arcf-walk-out-');
    writeFileSync(join(outside, 'o.txt'), 'o');
    symlinkSync(outside, join(root, 'link-dir'));
    symlinkSync(join(outside, 'o.txt'), join(root, 'link-file'));
    const w2 = walkRepo(root, { maxFiles: 100 });
    assert.ok(!w2.files.some((f) => f.path.startsWith('link')));
    assert.equal(w2.symlinksSkipped, 2);
    rmRetry(outside);
  } finally { rmRetry(root); }
});

test('readCapped reads text, refuses binary content and oversize files without reading them whole', () => {
  const root = tempDir('arcf-read-');
  try {
    writeFileSync(join(root, 'ok.json'), '{"a":1}');
    writeFileSync(join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
    writeFileSync(join(root, 'big.json'), 'x'.repeat(5000));
    assert.deepEqual(readCapped(root, 'ok.json', 100), { kind: 'text', text: '{"a":1}' });
    assert.equal(readCapped(root, 'bin.dat', 100).kind, 'binary');
    assert.deepEqual(readCapped(root, 'big.json', 100), { kind: 'too_large', bytes: 5000 });
    assert.equal(readCapped(root, 'missing.json', 100).kind, 'absent');
  } finally { rmRetry(root); }
});

test('readCapped refuses a symlink', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, () => {
  const root = tempDir('arcf-read-');
  try {
    writeFileSync(join(root, 'ok.json'), '{}');
    symlinkSync(join(root, 'ok.json'), join(root, 'link.json'));
    assert.equal(readCapped(root, 'link.json', 100).kind, 'symlink');
  } finally { rmRetry(root); }
});
