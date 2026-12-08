import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { digestOf, sha256Hex } from '../domain/digest.ts';
import type { CheckDefinition, CheckReceipt, Clock, ReceiptCause, Sha } from '../domain/types.ts';
import { redactSecrets } from './redact.ts';
import { mergeEnv, resolveSpawn } from './spawn.ts';
import type { SpawnContext } from './spawn.ts';

export interface RunOptions {
  cwd: string;
  candidateHead: Sha;
  /** The head the working directory was materialized from. Recorded on the receipt so it cannot be read as evidence for another head. */
  materializedHead?: Sha;
  clock: Clock;
  runId: string;
  env?: Record<string, string>;
  /** Cap on output retained in memory for the excerpt. The digest always covers the full output. */
  maxOutputBytes?: number;
  /** Test seam: override the platform and file probe used to decide how the command is started. */
  spawn?: Partial<Pick<SpawnContext, 'platform' | 'exists' | 'pathExt'>>;
}

export const EXCERPT_LIMIT = 4000;
const DEFAULT_MAX_OUTPUT = 1_000_000;
const KILL_GRACE_MS = 2000;

/** Resolve def.cwd inside the given root; null if it would escape. */
export function resolveCwd(root: string, sub?: string): string | null {
  const base = resolve(root);
  const target = resolve(base, sub ?? '.');
  const rel = relative(base, target);
  if (rel === '' ) return target;
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return target;
}

/** Best-effort kill of the whole process tree. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      // Asynchronous: a synchronous taskkill blocks the event loop (and so every cancellation) for a second or more.
      const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, stdio: 'ignore', windowsHide: true });
      k.on('error', () => { /* already gone */ }); k.unref();
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function receiptId(runId: string, checkId: string, head: string, startedAt: string): string {
  return `rcpt-${sha256Hex([runId, checkId, head, startedAt].join('\u0000')).slice(0, 16)}`;
}

/** Never throws: every failure mode becomes a receipt. */
export async function runCheck(def: CheckDefinition, o: RunOptions): Promise<CheckReceipt> {
  const startedAt = o.clock.now().toISOString();
  const t0 = performance.now();
  const cap = o.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const cwd = resolveCwd(o.cwd, def.cwd);
  const environment = { platform: process.platform, node: process.version, cwd: cwd ?? resolve(o.cwd) };

  const build = (
    state: CheckReceipt['state'], cause: ReceiptCause | undefined, exitCode: number | null, output: string, fullDigest?: string,
  ): CheckReceipt => {
    const receipt: CheckReceipt = {
      id: receiptId(o.runId, def.id, o.candidateHead, startedAt),
      checkId: def.id,
      definitionDigest: digestOf(def),
      candidateHead: o.candidateHead,
      state,
      exitCode,
      durationMs: Math.max(0, Math.round(performance.now() - t0)),
      environment,
      startedAt,
      outputDigest: fullDigest ?? sha256Hex(output),
      outputExcerpt: redactSecrets(output).slice(-EXCERPT_LIMIT),
    };
    if (cause) receipt.cause = cause;
    if (o.materializedHead !== undefined) receipt.materializedHead = o.materializedHead;
    return receipt;
  };

  if (cwd === null) return build('blocked', 'spawn_error', null, `check cwd "${def.cwd}" escapes the project directory`);

  return new Promise<CheckReceipt>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let spawnError: Error | null = null;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let tail = Buffer.alloc(0);
    const hash = sha256Stream();

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      const text = tail.toString('utf8');
      const digest = hash.digest();
      if (spawnError) resolvePromise(build('blocked', 'spawn_error', null, `${(spawnError as NodeJS.ErrnoException).code ?? ''} ${spawnError.message}`.trim()));
      else if (timedOut) resolvePromise(build('blocked', 'timeout', null, text + `\n[arcfactory: timed out after ${def.timeoutMs}ms]`, digest));
      else if (exitCode === 0) resolvePromise(build('pass', undefined, 0, text, digest));
      else resolvePromise(build('fail', 'exit_nonzero', exitCode, text, digest));
    };

    const env = mergeEnv(process.env, o.env ?? {});
    const planned = resolveSpawn(def.command, def.args, { platform: process.platform, env, cwd, ...(o.spawn ?? {}) });
    if (!planned.ok) {
      spawnError = new Error(planned.errors.join('; '));
      finish(null);
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(planned.value.command, planned.value.args, {
        cwd,
        shell: false,
        windowsVerbatimArguments: planned.value.windowsVerbatimArguments === true,
        windowsHide: true,
        detached: process.platform !== 'win32', // own process group so the tree can be killed
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (e) {
      spawnError = e as Error;
      finish(null);
      return;
    }

    const onData = (d: Buffer) => {
      hash.update(d);
      tail = Buffer.concat([tail, d]);
      if (tail.length > cap) tail = tail.subarray(tail.length - cap);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => { spawnError = e; finish(null); });
    child.on('close', (code) => finish(code));

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      // A surviving grandchild can hold the pipes open; do not wait for them forever.
      graceTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(null); }, KILL_GRACE_MS);
    }, def.timeoutMs);
  });
}

function sha256Stream(): { update(d: Uint8Array): void; digest(): string } {
  const h = createHash('sha256');
  return { update: (d) => { h.update(d); }, digest: () => h.digest('hex') };
}
