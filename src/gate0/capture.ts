import { execFile } from 'node:child_process';
import { resolveSpawn } from '../checks/spawn.ts';

export interface Captured {
  /** false when the command could not be started or exited nonzero. */
  ok: boolean;
  /** Exit code, or the spawn error code (`ENOENT`) when it never ran. */
  code: number | string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Why it could not be started safely, when `resolveSpawn` refused. */
  refused?: string;
}

/** Run a short, fixed local command with no shell (a Windows `.cmd` shim goes through `resolveSpawn`). Never rejects. */
export function runCapture(
  command: string, args: readonly string[], opts: { cwd?: string; env: Record<string, string | undefined>; timeoutMs?: number; platform?: string },
): Promise<Captured> {
  const started = Date.now();
  const plan = resolveSpawn(command, args, { platform: opts.platform ?? process.platform, env: opts.env, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
  if (!plan.ok) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: '', durationMs: 0, refused: plan.errors.join('; ') });
  return new Promise((resolve) => {
    execFile(plan.value.command, plan.value.args, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}), env: opts.env as NodeJS.ProcessEnv, timeout: opts.timeoutMs ?? 30_000, windowsHide: true, shell: false,
      windowsVerbatimArguments: plan.value.windowsVerbatimArguments === true, maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      const code = err ? ((err as NodeJS.ErrnoException).code ?? (err as { status?: number }).status ?? null) : 0;
      resolve({ ok: !err, code: code as number | string | null, stdout: String(stdout), stderr: String(stderr), durationMs: Date.now() - started });
    });
  });
}
