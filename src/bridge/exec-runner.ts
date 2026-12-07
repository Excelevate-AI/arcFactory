import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { RoleRunner } from './invoke.ts';
import { RunnerTimeoutError } from './invoke.ts';
import { resolveSpawn } from '../checks/spawn.ts';
import type { SpawnContext } from '../checks/spawn.ts';

export interface ExecRunnerOptions {
  cwd: string;
  timeoutMs?: number;
  /** Extra environment variables, layered over the current environment. */
  env?: Record<string, string>;
  /** Stdout cap in bytes (default 16 MiB). Exceeding it kills the child and rejects. */
  maxOutputBytes?: number;
  /** Test seam: override the platform and file probe used to decide how the command is started. */
  spawn?: Partial<Pick<SpawnContext, 'platform' | 'exists' | 'pathExt'>>;
}

const DEFAULT_MAX_OUTPUT = 16 * 1024 * 1024;

/**
 * RoleRunner adapter over a configured process. No shell: `command` and `args` go straight to
 * spawn. The Invocation JSON is written to stdin; stdout must be exactly one JSON document.
 */
export function execRunner(command: string, args: readonly string[], opts: ExecRunnerOptions): RoleRunner {
  return {
    run(invocation) {
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        let child: ChildProcess;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          fn();
        };

        const env = { ...process.env, ...opts.env };
        const planned = resolveSpawn(command, args, { platform: process.platform, env, cwd: opts.cwd, ...(opts.spawn ?? {}) });
        if (!planned.ok) {
          reject(new Error(`${command} cannot be started safely: ${planned.errors.join('; ')}`));
          return;
        }
        try {
          child = spawn(planned.value.command, planned.value.args, {
            cwd: opts.cwd,
            env,
            windowsVerbatimArguments: planned.value.windowsVerbatimArguments === true,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            shell: false,
          });
        } catch (e) {
          reject(e);
          return;
        }

        const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
          finish(() => {
            killTree(child);
            reject(new RunnerTimeoutError(`${command} exceeded ${opts.timeoutMs}ms and was killed`));
          });
        }, opts.timeoutMs);

        const cap = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
        child.stdout!.setEncoding('utf8');
        child.stderr!.setEncoding('utf8');
        child.stdout!.on('data', (d: string) => {
          stdout += d;
          if (stdout.length > cap) {
            finish(() => { killTree(child); reject(new Error(`${command} produced more than ${cap} bytes of output`)); });
          }
        });
        child.stderr!.on('data', (d: string) => { if (stderr.length < 4000) stderr += d; });
        child.on('error', (e) => finish(() => reject(e)));
        child.stdin!.on('error', () => { /* child may exit before reading; the exit code reports it */ });
        child.on('close', (code, signal) => finish(() => {
          if (code !== 0) {
            reject(new Error(`${command} failed with exit code ${code ?? `signal ${signal}`}: ${stderr.trim()}`));
            return;
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error(`${command} did not write a single JSON document to stdout`));
          }
        }));

        child.stdin!.end(JSON.stringify(invocation));
      });
    },
  };
}

/** Best-effort: SIGKILL on POSIX; `taskkill /T /F` on Windows so grandchildren die too. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      try { child.kill(); } catch { /* already gone */ }
    });
    return;
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}
