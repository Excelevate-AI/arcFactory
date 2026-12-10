import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fail, ok } from '../../src/domain/result.ts';
import type { DoctorProbes } from '../../src/doctor/index.ts';

export interface Sandbox {
  repo: string;
  state: string;
  bin: string;
  cleanup: () => void;
  write: (rel: string, text: string) => void;
  /** Put an executable file (any content) on the sandbox PATH directory. */
  exe: (name: string) => string;
}

export function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'arcf-doctor-'));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  return {
    repo, bin, state: join(root, 'state', 'proj'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    write(rel, text) { const p = join(repo, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); },
    exe(name) { const p = join(bin, name); writeFileSync(p, '#!/bin/sh\nexit 0\n'); chmodSync(p, 0o755); return p; },
  };
}

export const GOOD_PROBES: DoctorProbes = {
  nodeVersion: () => 'v22.20.0',
  probeGit: async () => ({ version: '2.43.0', worktree: true, inRepo: true }),
  probeClaude: async () => ({ version: '2.1.0' }),
  probeArcstackVersion: async () => ({ version: '1.2.3' }),
  probeSh: async () => '/usr/bin/sh',
  probeDocker: async () => null,
  probeDockerImage: async () => false,
};

export const resolver = (dir: string) => () => ok(dir);
export const refusing = (...errors: string[]) => () => fail(...errors);

export function recipeText(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ projectId: 'proj-alpha', arcstackVersion: '1.2.3', ...over });
}
