import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { materializeHead } from '../../src/workspace/materialize.ts';
import { git, makeRepo, tempDir } from './helpers.ts';

/** Commit a tree entry at `path` without writing it to the work tree (an argv would be too long for Windows). */
function commitPath(root: string, path: string): string {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: 'x\n' }).toString().trim();
  execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: root, input: `100644 ${blob}\t${path}\n` });
  return git(root, '-c', 'user.name=T', '-c', 'user.email=t@x', 'commit-tree', git(root, 'write-tree'), '-p', 'HEAD', '-m', 'long');
}

for (const [name, path] of [
  ['a path longer than 4000 characters', Array.from({ length: 30 }, () => 'd'.repeat(200)).join('/') + '/f.txt'],
  ['a single name longer than 255 bytes', `src/${'n'.repeat(300)}.txt`],
] as const) {
  test(`materializeHead refuses ${name} before writing anything, and registers no worktree`, async () => {
    const repo = makeRepo();
    const out = tempDir('arcf-out-');
    try {
      const head = commitPath(repo.root, path);
      const dir = join(out, 'view');
      const m = await materializeHead({ repoRoot: repo.root, head, dir });
      assert.equal(m.ok, false);
      if (!m.ok) assert.match(m.errors.join(' '), /path too long to write/);
      assert.equal(existsSync(dir), false, 'nothing was created');
      assert.ok(!/view/.test(git(repo.root, 'worktree', 'list', '--porcelain')), 'no worktree registered');
    } finally { repo.cleanup(); }
  });
}
