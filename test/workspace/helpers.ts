import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** An object id that is not in the repository but has the repository's id length (40 hex for SHA-1, 64 for SHA-256). */
export function fakeObjectId(cwd: string, ch = 'a'): string {
  return ch.repeat(git(cwd, 'rev-parse', 'HEAD').length);
}

export function tempDir(prefix = 'arcf-ws-'): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

export function write(root: string, rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

export interface TestRepo { root: string; base: string; cleanup(): void }

/** Real temp git repo with one commit on branch `main`. `objectFormat` pins SHA-1 or SHA-256; omitted, git's default (and `GIT_DEFAULT_HASH`) applies. */
export function makeRepo(
  files: Record<string, string> = { 'README.md': 'hello\n', 'src/a.ts': 'export const a = 1;\n' },
  opts: { objectFormat?: 'sha1' | 'sha256' } = {},
): TestRepo {
  const root = tempDir('arcf-repo-');
  git(root, 'init', '-q', '-b', 'main', ...(opts.objectFormat ? [`--object-format=${opts.objectFormat}`] : []));
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  for (const [k, v] of Object.entries(files)) write(root, k, v);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, base: git(root, 'rev-parse', 'HEAD'), cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) };
}
