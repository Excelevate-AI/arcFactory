import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { digestOf } from '../domain/digest.ts';

/** The part of the recipe's `runner` setting a boundary receipt is bound to. */
export interface RunnerConfig { command: string; args: readonly string[]; timeoutMs?: number }

/** Where a relative command or argument is read from, and which PATH finds a bare command. Defaults: this process's. */
export interface DigestWhere { cwd?: string; env?: Record<string, string | undefined> }

interface FileId { path: string; sha256: string }

const FORMAT = 'arcfactory.runner.digest/1';

function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

/** SHA-256 of a file in chunks, so a large executable (a node binary) is never held in memory whole. */
function fileSha256(p: string): string | null {
  let fd: number;
  try { fd = openSync(p, 'r'); } catch { return null; }
  try {
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
    return h.digest('hex');
  } catch { return null; } finally { closeSync(fd); }
}

function envOf(env: Record<string, string | undefined>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** The file `command` would start from `cwd`: a path is taken as given, a bare name is searched on PATH (with PATHEXT on Windows). */
function resolveCommand(command: string, cwd: string, env: Record<string, string | undefined>): string | null {
  const win = process.platform === 'win32';
  const exts = win ? (envOf(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [];
  const candidates = (base: string): string[] => [base, ...exts.flatMap((e) => [base + e.toLowerCase(), base + e])];
  const hasSep = command.includes('/') || (win && command.includes('\\'));
  const bases = hasSep ? [isAbsolute(command) ? command : resolve(cwd, command)] : (envOf(env, 'PATH') ?? '').split(delimiter).filter(Boolean).map((d) => join(d, command));
  for (const b of bases) for (const c of candidates(b)) if (isFile(c)) return c;
  return null;
}

function identify(p: string | null): FileId | null {
  if (p === null) return null;
  const sha256 = fileSha256(p);
  return sha256 === null ? null : { path: p, sha256 };
}

/**
 * The exact configuration a boundary receipt is valid for: a SHA-256 over the canonical JSON of the command, its arguments, the
 * timeout, the platform, the resolved absolute path of the executable and that file's content hash. Two things beyond the bare minimum
 * are included on purpose: a file named in the arguments (the script a `node role.mjs` runner actually runs) is hashed too, and a
 * configuration whose executable cannot be found is a different configuration from one that can. `undefined` (no runner configured:
 * the test seam) has its own digest.
 *
 * What it does not cover: files the runner reads at run time on its own (a plugin, a model client, an environment variable). A runner
 * that loads different behaviour from there is the same digest and a different runner; that is why the receipt says what it measured.
 */
export function runnerDigest(runner: RunnerConfig | undefined, platform: string = process.platform, where: DigestWhere = {}): string {
  if (runner === undefined) return digestOf({ format: FORMAT, runner: null, platform });
  const cwd = where.cwd ?? process.cwd();
  const env = where.env ?? process.env;
  const argFiles = runner.args.flatMap((arg, index) => {
    if (arg === '' || arg.startsWith('-')) return [];
    const p = resolve(cwd, arg);
    const id = isFile(p) ? identify(p) : null;
    return id === null ? [] : [{ index, ...id }];
  });
  return digestOf({
    format: FORMAT, command: runner.command, args: [...runner.args], timeoutMs: runner.timeoutMs ?? null, platform,
    executable: identify(resolveCommand(runner.command, cwd, env)), argFiles,
  });
}
