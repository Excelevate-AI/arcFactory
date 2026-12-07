import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { RoleRunner, RunOptions } from './invoke.ts';
import type { Invocation } from './schema.ts';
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
  /** What to write to the child's stdin. Default: the Invocation as JSON. */
  input?: (invocation: Invocation) => string;
  /** Turns the child's whole stdout into the raw result. Default: `JSON.parse`. A throw rejects the call. */
  parseOutput?: (stdout: string) => unknown;
  /** false: the child gets only `env` (plus the no-git-transport defaults), not this process's environment. Default true. */
  inheritEnv?: boolean;
  /** Called once per child, however it ends, with what was observed. Never throws into the runner. */
  onExit?: (observed: ExecObservation) => void;
}

export interface ExecObservation {
  command: string;
  args: string[];
  cwd: string;
  /** null when the child was killed or never started. */
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** How the call ended: the child exited, was killed on timeout or abort, or could not start. */
  outcome: 'exited' | 'timeout' | 'aborted' | 'output_cap' | 'spawn_error';
  stderr: string;
}

const NO_GIT_TRANSPORT: Record<string, string> = { GIT_ALLOW_PROTOCOL: 'none', GIT_SSH_COMMAND: 'false', GIT_TERMINAL_PROMPT: '0' };
const DEFAULT_MAX_OUTPUT = 16 * 1024 * 1024;

/**
 * RoleRunner adapter over a configured process. No shell: `command` and `args` go straight to
 * spawn. The Invocation JSON is written to stdin; stdout must be exactly one JSON document.
 */
export function execRunner(command: string, args: readonly string[], opts: ExecRunnerOptions): RoleRunner {
  return {
    run(invocation, runOpts?: RunOptions) {
      return new Promise<unknown>((resolve, reject) => {
        const signal = runOpts?.signal;
        if (signal?.aborted) { reject(new Error(`${command} was not started: the run gave up on it`)); return; }
        let stdinText: string;
        try { stdinText = opts.input ? opts.input(invocation) : JSON.stringify(invocation); } catch (e) { reject(e); return; }
        let settled = false;
        let stdout = '';
        let stderr = '';
        let child: ChildProcess;
        const startedAt = Date.now();
        let planned: ReturnType<typeof resolveSpawn> | undefined;
        const observe = (outcome: ExecObservation['outcome'], exitCode: number | null = null, sig: string | null = null) => {
          try {
            opts.onExit?.({
              command, args: planned?.ok ? planned.value.args : [...args], cwd: opts.cwd, exitCode, signal: sig,
              durationMs: Date.now() - startedAt, outcome, stderr,
            });
          } catch { /* an observer must not break the call */ }
        };
        const onAbort = () => finish(() => {
          killTree(child);
          observe('aborted');
          reject(new RunnerTimeoutError(`${command} was stopped: the run gave up on it (slice wall clock or cancellation)`));
        });
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          fn();
        };

        // The role gets no git transport by default: a push to a path or URL leaves no local trace, so it is prevented here
        // rather than detected (GIT_ALLOW_PROTOCOL overrides config such as `-c protocol.file.allow=always`). `opts.env` may
        // loosen this on purpose. It does not contain a role that runs its own git with a cleaned environment.
        const env = mergeEnv(opts.inheritEnv === false ? {} : process.env, { ...NO_GIT_TRANSPORT, ...opts.env });
        planned = resolveSpawn(command, args, { platform: process.platform, env, cwd: opts.cwd, ...(opts.spawn ?? {}) });
        if (!planned.ok) {
          observe('spawn_error');
          reject(new Error(`${command} cannot be started safely: ${planned.errors.join('; ')}`));
          return;
        }
        try {
          child = spawn(planned.value.command, planned.value.args, {
            cwd: opts.cwd,
            env,
            windowsVerbatimArguments: planned.value.windowsVerbatimArguments === true,
            stdio: ['pipe', 'pipe', 'pipe'],
            // Own process group on POSIX, so an abort or timeout can stop the whole tree, not just the direct child.
            detached: process.platform !== 'win32',
            windowsHide: true,
            shell: false,
          });
        } catch (e) {
          observe('spawn_error');
          reject(e);
          return;
        }

        const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
          finish(() => {
            killTree(child);
            observe('timeout');
            reject(new RunnerTimeoutError(`${command} exceeded ${opts.timeoutMs}ms and was killed`));
          });
        }, opts.timeoutMs);

        signal?.addEventListener('abort', onAbort, { once: true });

        const cap = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
        child.stdout!.setEncoding('utf8');
        child.stderr!.setEncoding('utf8');
        child.stdout!.on('data', (d: string) => {
          stdout += d;
          if (stdout.length > cap) {
            finish(() => { killTree(child); observe('output_cap'); reject(new Error(`${command} produced more than ${cap} bytes of output`)); });
          }
        });
        child.stderr!.on('data', (d: string) => { if (stderr.length < 4000) stderr += d; });
        child.on('error', (e) => finish(() => { observe('spawn_error'); reject(e); }));
        child.stdin!.on('error', () => { /* child may exit before reading; the exit code reports it */ });
        child.on('close', (code, sig) => finish(() => {
          if (code !== 0) {
            observe('exited', code, sig);
            reject(new Error(`${command} failed with exit code ${code ?? `signal ${sig}`}: ${stderr.trim()}`));
            return;
          }
          let value: unknown;
          try {
            value = opts.parseOutput ? opts.parseOutput(stdout) : JSON.parse(stdout);
          } catch (e) {
            observe('exited', code, sig);
            reject(opts.parseOutput && e instanceof Error ? e : new Error(`${command} did not write a single JSON document to stdout`));
            return;
          }
          observe('exited', code, sig); // after the parse, so an observer that was handed data by parseOutput can read it
          resolve(value);
        }));

        child.stdin!.end(stdinText);
      });
    },
  };
}

/** Best-effort: SIGKILL of the process group on POSIX; `taskkill /T /F` on Windows so grandchildren die too. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      try { child.kill(); } catch { /* already gone */ }
    });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* no group (not detached) or already gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/**
 * Merge environments. Windows names are case-insensitive, so a later `PATH` must replace an inherited `Path` instead of
 * sitting beside it (the child would see whichever it found first).
 */
function mergeEnv(base: NodeJS.ProcessEnv, over: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...base };
  if (process.platform === 'win32') {
    for (const k of Object.keys(over)) for (const have of Object.keys(out)) if (have !== k && have.toUpperCase() === k.toUpperCase()) delete out[have];
  }
  return { ...out, ...over };
}
