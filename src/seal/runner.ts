// Adapted from VeriFact (MIT, same author). See NOTICE.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface RunResult { code: number | null; stdout: string; stderr: string }
export interface RunOptions { input?: string; timeoutMs?: number }
/** How sealing runs `powershell`, `icacls`, `whoami` and `security`. Injected in tests; never a shell. */
export type CommandRunner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

/** `execFile` with an argument array and no shell. Never rejects: a command that cannot start has `code: null`. */
export const defaultCommandRunner: CommandRunner = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: opts.timeoutMs ?? 60_000, windowsHide: true, shell: false, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : null;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (err?.message ?? '')) });
    });
    child.stdin?.on('error', () => { /* the child exited before reading its input */ });
    child.stdin?.end(opts.input ?? '');
  });

/**
 * Absolute path of a Windows system binary under `%SystemRoot%\System32` (for example `whoami.exe` or
 * `WindowsPowerShell\v1.0\powershell.exe`), so an entry earlier on PATH cannot stand in for it. Falls back to the bare file name
 * only when the System32 copy is absent.
 */
export function windowsSystemBinary(relative: string, env: Record<string, string | undefined> = process.env): string {
  const configured = env.SystemRoot?.trim();
  const root = configured && path.win32.isAbsolute(configured) ? configured : 'C:\\Windows';
  const full = path.join(root, 'System32', ...relative.split('\\'));
  return existsSync(full) ? full : path.win32.basename(relative);
}
