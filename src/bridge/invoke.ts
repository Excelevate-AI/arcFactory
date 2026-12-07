import { validateInvocation, validateBridgeResult, SCHEMA_VERSION } from './schema.ts';
import type { Invocation, BridgeResult } from './schema.ts';
import { migrateLegacyIdentifiers } from './legacy.ts';

/** The seam to arcStack / Claude Code. Output is raw and untrusted. */
export interface RoleRunner {
  /**
   * `opts.signal` aborts when the controller gives up on the call (slice wall clock or run cancellation). A runner that
   * owns a process must stop it then: abandoning the promise would leave the role running unobserved. Optional, so
   * runners written against the one-argument form keep working.
   */
  run(invocation: Invocation, opts?: RunOptions): Promise<unknown>;
}

export interface RunOptions { signal?: AbortSignal }

export type BlockedKind = 'malformed' | 'unsupported_version' | 'identity_mismatch' | 'runner_error' | 'timeout';
export interface Blocked { reason: string; kind: BlockedKind }

export type InvokeOutcome =
  | { ok: true; result: BridgeResult; migrated: string[] }
  | { ok: false; blocked: Blocked };

export interface InvokeOptions {
  pinnedVersion: string;
  timeoutMs?: number;
  /** Passed through to the runner; aborting it asks the runner to stop what it started. */
  signal?: AbortSignal;
  /** Rewrite legacy `estack` identifiers in the raw result before validating (one adapter). Default false. */
  acceptLegacy?: boolean;
}

/** Thrown (rejected) by runners that enforce their own deadline; invokeRole maps it to `timeout`. */
export class RunnerTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerTimeoutError';
  }
}

function blocked(kind: BlockedKind, reason: string): InvokeOutcome {
  return { ok: false, blocked: { kind, reason } };
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Runs one role and returns either a validated result or a block. Never throws.
 * A runner-reported `status: 'blocked'` is a valid result (ok: true); the caller reads `result.status`.
 */
export async function invokeRole(
  runner: RoleRunner,
  invocation: Invocation,
  opts: InvokeOptions,
): Promise<InvokeOutcome> {
  const inv = validateInvocation(invocation);
  if (!inv.ok) return blocked('malformed', `invalid invocation: ${inv.errors.join('; ')}`);

  let raw: unknown;
  try {
    raw = await withDeadline(Promise.resolve().then(() => runner.run(inv.value, opts.signal ? { signal: opts.signal } : undefined)), opts.timeoutMs);
  } catch (e) {
    if (e instanceof RunnerTimeoutError) return blocked('timeout', e.message);
    return blocked('runner_error', describe(e));
  }

  let migrated: string[] = [];
  if (opts.acceptLegacy) {
    try {
      const m = migrateLegacyIdentifiers(raw);
      raw = m.value;
      migrated = m.migrated;
    } catch (e) {
      return blocked('malformed', `result could not be inspected: ${describe(e)}`);
    }
  }

  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const v = (raw as Record<string, unknown>)['schemaVersion'];
    if (v !== undefined && v !== SCHEMA_VERSION) {
      return blocked('unsupported_version', `unsupported schemaVersion ${JSON.stringify(v)}`);
    }
  }
  const parsed = validateBridgeResult(raw);
  if (!parsed.ok) return blocked('malformed', `invalid result: ${parsed.errors.join('; ')}`);
  const res = parsed.value;

  if (res.arcstackVersion !== opts.pinnedVersion) {
    return blocked('unsupported_version', `arcStack version ${res.arcstackVersion} is not the pinned ${opts.pinnedVersion}`);
  }
  const mismatches: string[] = [];
  if (res.invocationId !== inv.value.invocationId) mismatches.push('invocationId');
  if (res.role !== inv.value.role) mismatches.push('role');
  if (res.stage !== inv.value.stage) mismatches.push('stage');
  if (res.inputRevision !== inv.value.inputRevision) mismatches.push('inputRevision');
  if (mismatches.length > 0) {
    return blocked('identity_mismatch', `result does not echo the invocation: ${mismatches.join(', ')}`);
  }
  return { ok: true, result: res, migrated };
}

function withDeadline<T>(p: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (timeoutMs === undefined) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RunnerTimeoutError(`runner exceeded ${timeoutMs}ms`)), timeoutMs);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}
