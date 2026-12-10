import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { rmRetry } from '../rm-retry.ts';
import { scanDirectory } from '../../src/secretscan/index.ts';

export function tempDir(t: TestContext, prefix = 'af-scan-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmRetry(dir));
  return dir;
}

// Fake credentials are assembled at runtime so no key-shaped literal is ever committed.
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const rand = (n: number, alphabet = ALNUM): string => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const FAKE = {
  anthropic: () => ['sk', 'ant', 'api03', rand(48)].join('-'),
  openai: () => ['sk', 'proj', rand(48)].join('-'),
  aws: () => `${'AK'}${'IA'}${rand(16, UPPER)}`,
  githubClassic: () => `${'gh'}${'p_'}${rand(36)}`,
  githubOauth: () => `${'gh'}${'o_'}${rand(36)}`,
  githubServer: () => `${'gh'}${'s_'}${rand(36)}`,
  githubPat: () => `${'github'}${'_pat_'}${rand(22)}_${rand(59)}`,
  stripeLive: () => `${'sk'}${'_live_'}${rand(24)}`,
  stripeRestricted: () => `${'rk'}${'_live_'}${rand(24)}`,
  slack: () => `${'xo'}${'xb-'}${rand(11, '0123456789')}-${rand(12, '0123456789')}-${rand(24)}`,
  pem: () => `${'-----BEGIN '}${'RSA PRIVATE KEY-----'}\n${rand(64)}\n-----END RSA PRIVATE KEY-----`,
  jwt: () => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: rand(8), iat: 1 })}.${rand(43)}`,
  bearer: () => `Authorization: ${'Bear'}${'er'} ${rand(40)}`,
  entropy: () => `client_secret = "${rand(40)}"`,
};

/** Writes files into a fresh directory and returns it with their paths. */
export function tree(t: TestContext, files: Record<string, string | Buffer>) {
  const dir = tempDir(t);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return { dir, paths: Object.keys(files) };
}

export function scan(t: TestContext, files: Record<string, string | Buffer>, allowlist: string[] = []) {
  const d = tree(t, files);
  return scanDirectory(d.dir, d.paths, { allowlist });
}

export const git = (repo: string, ...args: string[]): string =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A real repository (git's default object format, or SHA-256 under GIT_DEFAULT_HASH) with one commit holding `files`. */
export function repoWith(t: TestContext, files: Record<string, string | Buffer>, objectFormat?: 'sha1' | 'sha256'): string {
  const repo = tempDir(t, 'af-repo-');
  git(repo, 'init', '-q', '-b', 'main', ...(objectFormat ? [`--object-format=${objectFormat}`] : []));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}
