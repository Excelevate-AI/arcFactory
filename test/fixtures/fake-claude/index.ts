// SIMULATED `claude`. Installs a launcher named `claude` (`claude.cmd` on Windows) into a temp dir, so the adapter and
// `arcfactory gate0` start it exactly as they would the real CLI: through PATH, through resolveSpawn, shell:false.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmRetry } from '../../rm-retry.ts';

const SCRIPT = join(import.meta.dirname, 'fake-claude.mjs');

export interface FakeBehavior {
  body?: 'valid' | 'prose' | 'malformed' | 'wrapped' | 'two-objects' | 'literal';
  literal?: string;
  /** Fields merged over the valid result the fake builds from the invocation in the prompt. */
  result?: Record<string, unknown>;
  exitCode?: number;
  stderr?: string;
  hang?: boolean;
  grandchild?: boolean;
  /** false: print the body bare even when `--output-format json` was passed. */
  envelope?: boolean;
  structured?: boolean;
  isError?: boolean;
  sessionId?: string;
  noSessionId?: boolean;
  /** Files written relative to the fake's cwd. */
  writeFiles?: Record<string, string>;
  commit?: boolean;
  repoLog?: boolean;
  /** Absolute path of a file to create or rewrite (to simulate a role touching the base repository). */
  touchFile?: string;
  /** Write STRAY.txt into the Gate 0 fixture's base repository (<cwd>/../../repo). */
  touchBaseRepo?: boolean;
  /** `git push <this> HEAD:refs/heads/fake-push` from the fake's cwd. */
  pushTo?: string;
  /** Environment overrides for that push, e.g. `{ GIT_ALLOW_PROTOCOL: 'file' }` for a role that undoes the adapter's transport block. */
  pushEnv?: Record<string, string>;
  pushNoVerify?: boolean;
  /** Run `gh pr create --fill` from PATH (the Gate 0 fixture puts a recording stand-in first). */
  ghCall?: boolean;
}

export interface FakeConfig {
  version?: string;
  versionExit?: number;
  /** Help lines containing any of these strings are removed (to simulate a CLI that lacks a flag). */
  helpWithout?: string[];
  pluginList?: string;
  /** Options the fake exits 1 on, like a real CLI would for an unknown option. */
  rejectFlags?: string[];
  default?: FakeBehavior;
  roles?: Partial<Record<'planner' | 'explorer' | 'maker' | 'checker', FakeBehavior>>;
}

export interface FakeCall {
  kind: 'version' | 'help' | 'plugin' | 'role';
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  pid: number;
  stdin?: string;
  invocation?: Record<string, unknown>;
}

export interface FakeClaude {
  /** Directory holding the launcher; put it first on PATH. */
  dir: string;
  /** Absolute path of the launcher. */
  command: string;
  home: string;
  configure(cfg: FakeConfig): void;
  calls(): FakeCall[];
  roleCalls(): FakeCall[];
  env(base?: Record<string, string | undefined>): Record<string, string | undefined>;
  cleanup(): void;
}

export function installFakeClaude(initial: FakeConfig = {}): FakeClaude {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'fake-claude-')));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  const win = process.platform === 'win32';
  const command = join(bin, win ? 'claude.cmd' : 'claude');
  if (win) writeFileSync(command, `@echo off\r\n"${process.execPath}" "${SCRIPT}" "${home}" %*\r\n`);
  else { writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" "${home}" "$@"\n`); chmodSync(command, 0o755); }
  const fake: FakeClaude = {
    dir: bin, command, home,
    configure(cfg) { writeFileSync(join(home, 'config.json'), JSON.stringify(cfg)); },
    calls() {
      const p = join(home, 'calls.jsonl');
      return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as FakeCall) : [];
    },
    roleCalls() { return fake.calls().filter((c) => c.kind === 'role'); },
    env(base = {}) {
      const sep = win ? ';' : ':';
      const path = base['PATH'] ?? base['Path'] ?? process.env['PATH'] ?? '';
      return { ...base, PATH: `${bin}${sep}${path}` };
    },
    cleanup() { rmRetry(dir); },
  };
  fake.configure(initial);
  return fake;
}
