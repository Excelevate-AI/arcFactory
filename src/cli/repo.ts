import { resolve } from 'node:path';
import { gitRun } from '../workspace/index.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';

/** The work tree root that holds `io.cwd`, or null when `io.cwd` is not inside a Git work tree. */
export async function findRepoRoot(io: Io): Promise<string | null> {
  const r = await gitRun(io.cwd, ['rev-parse', '--show-toplevel']);
  const top = r.stdout.trim();
  return r.code === 0 && top !== '' ? resolve(top) : null;
}

/** Repo root for a command that needs one; prints the NFR-08 failure and returns null otherwise. */
export async function requireRepo(io: Io, stage: string): Promise<string | null> {
  const root = await findRepoRoot(io);
  if (root) return root;
  reportFailure(io, {
    error: `${io.cwd} is not inside a Git work tree`, stage, workChanged: 'no',
    next: 'Run arcfactory from inside the project repository (or create one with "git init").',
  });
  return null;
}
