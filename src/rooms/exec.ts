// Adapted from VeriFact (MIT, same author). See NOTICE.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';

type Env = Record<string, string | undefined>;

export interface ExecResult {
  /** The exit code, or null when the process could not start, was killed or hit the output limit. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the process was killed for running past `timeoutMs`. */
  timedOut?: boolean;
  /** Raw stdout bytes, present when `binary: true` was asked for. */
  stdoutBytes?: Buffer;
}

export interface ExecOptions {
  /** Stdin. A Buffer is written as raw bytes (a tar stream for `docker cp -`). */
  input?: string | Buffer;
  timeoutMs?: number;
  /** Per stream: past this many bytes the process is killed and the code is null. Default: no limit. */
  maxOutputBytes?: number;
  /** Also return the raw stdout bytes as `stdoutBytes`. */
  binary?: boolean;
  /** Directories whose programs must never run (the target repository). Each one also covers its enclosing git work tree. The cwd is always untrusted. */
  untrustedDirs?: string[];
}

export type CommandRunner = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

const WIN_SPAWNABLE = ['.COM', '.EXE'];
// Tried lower case first: the returned path then keeps the spelling callers expect (`prog.exe`), and the match is case-insensitive on Windows anyway.
const WIN_CANDIDATES = [...WIN_SPAWNABLE.map((e) => e.toLowerCase()).reverse(), ...WIN_SPAWNABLE.slice().reverse()];

/**
 * Finds an executable using only absolute PATH entries outside every untrusted directory (and its git work tree). Empty, `.` and relative PATH
 * entries are ignored, so a program planted in the working directory never wins. Returns null when no trusted copy exists: callers do not fall
 * back to a bare-name search. On Windows only `.exe` and `.com` are accepted (there is no shell, so `.cmd` and `.bat` shims are never started).
 */
export function resolveExecutable(cmd: string, opts: { platform: NodeJS.Platform; env: Env; untrustedDirs: string[] }): string | null {
  const isWin = opts.platform === 'win32';
  const p = isWin ? win32 : posix;
  const untrusted = expandUntrusted(opts.untrustedDirs, opts.platform);
  const trusted = (file: string) => !untrusted.some((u) => isInside(realOrSelf(file), u, opts.platform));
  const exts = isWin ? windowsExtensions(cmd) : [''];

  if (p.isAbsolute(cmd)) {
    for (const ext of exts) {
      const file = cmd + ext;
      if (isRunnableFile(file, isWin) && trusted(file)) return file;
    }
    return null;
  }
  if (cmd.includes('/') || cmd.includes('\\')) return null; // a relative path is never resolved
  const pathVar = (isWin ? (opts.env['Path'] ?? opts.env['PATH'] ?? opts.env['path']) : opts.env['PATH']) ?? '';
  for (const raw of pathVar.split(isWin ? ';' : ':')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir === '' || !p.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = p.join(dir, cmd + ext);
      if (isRunnableFile(file, isWin) && trusted(file) && trusted(dir)) return file;
    }
  }
  return null;
}

/** A working directory outside every untrusted directory (the OS temp directory, else the home directory). */
function trustedCwd(untrusted: string[]): string | null {
  const expanded = expandUntrusted(untrusted, process.platform);
  return [tmpdir(), homedir()].map((d) => realOrSelf(d)).find((d) => !expanded.some((u) => isInside(d, u, process.platform))) ?? null;
}

/** Streaming counterpart of `runCommand`, with the same trust rules. No shell. */
export function spawnTrusted(cmd: string, args: string[], opts: { untrustedDirs?: string[] } = {}): ChildProcess {
  const untrusted = [process.cwd(), ...(opts.untrustedDirs ?? [])];
  const resolved = resolveExecutable(cmd, { platform: process.platform, env: process.env, untrustedDirs: untrusted });
  if (!resolved) throw new Error(`command not found on trusted PATH: ${cmd}`);
  const cwd = trustedCwd(untrusted);
  if (!cwd) throw new Error('no trusted working directory outside the target repository');
  return spawn(resolved, args, { shell: false, cwd, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' }, windowsHide: true, stdio: 'pipe' });
}

/** Runs a resolved absolute executable from a trusted working directory. It never throws: a failure becomes a null code and a message in `stderr`. */
export const runCommand: CommandRunner = async (cmd, args, opts = {}) => {
  const untrusted = [process.cwd(), ...(opts.untrustedDirs ?? [])];
  const resolved = resolveExecutable(cmd, { platform: process.platform, env: process.env, untrustedDirs: untrusted });
  if (!resolved) return { code: null, stdout: '', stderr: `command not found on trusted PATH: ${cmd}` };
  const cwd = trustedCwd(untrusted);
  if (!cwd) return { code: null, stdout: '', stderr: 'no trusted working directory outside the target repository' };
  const env = { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' };
  return new Promise((done) => {
    const child = spawn(resolved, args, { shell: false, cwd, env, windowsHide: true });
    const out: Buffer[] = [];
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    const limit = opts.maxOutputBytes ?? Infinity;
    let settled = false;
    const finish = (r: Omit<ExecResult, 'stdout'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const bytes = Buffer.concat(out);
      done({ ...r, stdout: bytes.toString('utf8'), ...(opts.binary ? { stdoutBytes: bytes } : {}) });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stderr: `${stderr}\ntimed out after ${opts.timeoutMs ?? 60_000}ms`, timedOut: true });
    }, opts.timeoutMs ?? 60_000);
    const overflow = () => {
      child.kill();
      finish({ code: null, stderr });
    };
    child.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > limit) return overflow();
      out.push(d);
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      errBytes += Buffer.byteLength(d);
      if (errBytes > limit) return overflow();
      stderr += d;
    });
    child.on('error', (e) => finish({ code: null, stderr: e.message }));
    child.on('close', (code) => finish({ code, stderr }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
};

function windowsExtensions(cmd: string): string[] {
  return WIN_SPAWNABLE.some((e) => cmd.toUpperCase().endsWith(e)) ? [''] : WIN_CANDIDATES;
}

function isRunnableFile(file: string, isWin: boolean): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (!isWin) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The real path of each untrusted directory plus its enclosing git work tree (found by walking up to a `.git`, a directory or a pointer file). */
function expandUntrusted(dirs: string[], platform: NodeJS.Platform): string[] {
  const out: string[] = [];
  for (const d of dirs) {
    const real = realOrSelf(d);
    out.push(real);
    for (let cur = real; ; ) {
      if (existsSync(join(cur, '.git'))) {
        out.push(cur);
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return out.map((d) => fold(d, platform));
}

function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function fold(p: string, platform: NodeJS.Platform): string {
  const n = resolve(p);
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

function isInside(child: string, foldedParent: string, platform: NodeJS.Platform): boolean {
  const rel = relative(foldedParent, fold(child, platform));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
