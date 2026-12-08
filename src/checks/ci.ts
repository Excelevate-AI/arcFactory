import { canonicalJson, digestOf, sha256Hex } from '../domain/digest.ts';
import { ok, type Result } from '../domain/result.ts';
import type { CheckReceipt, ReceiptCause, Sha } from '../domain/types.ts';
import { redactSecrets } from './redact.ts';

export interface CiValidationOptions {
  candidateHead: Sha;
  provider: string;
  expectedWorkflow?: string;
  now: Date;
  maxAgeMs: number;
  /** Receipt check id; default "ci". */
  checkId?: string;
  runId?: string;
}

const PENDING_STATUSES = new Set(['pending', 'queued', 'in_progress', 'waiting', 'requested']);
const FAIL_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);
/** Tolerated clock skew between the CI provider and this machine. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const time = (v: unknown): number | undefined => {
  const s = str(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
};

/**
 * AF-022: classify a raw provider result into a receipt. A pass requires a completed run with
 * conclusion success, from the expected provider/workflow, on exactly the candidate head, and fresh.
 * Always returns a receipt (ok:true) for any input; read `state`/`cause`, never assume ok means pass.
 */
export function validateCiResult(raw: unknown, o: CiValidationOptions): Result<CheckReceipt> {
  const checkId = o.checkId ?? 'ci';
  const nowIso = o.now.toISOString();
  const obj = isObject(raw) ? raw : undefined;
  const startedMs = time(obj?.startedAt);
  const completedMs = time(obj?.completedAt);
  const startedAt = startedMs !== undefined ? new Date(startedMs).toISOString() : nowIso;

  let rawJson: string;
  try { rawJson = canonicalJson(raw === undefined ? null : raw); } catch { rawJson = 'null'; }

  const make = (state: CheckReceipt['state'], cause: ReceiptCause | undefined, why: string): Result<CheckReceipt> => {
    const summary = str(obj?.summary);
    const detail = [
      `provider=${str(obj?.provider) ?? '?'}`, `workflow=${str(obj?.workflow) ?? '?'}`,
      `status=${str(obj?.status) ?? '?'}`, `conclusion=${str(obj?.conclusion) ?? '?'}`,
      `headSha=${str(obj?.headSha) ?? '?'}`, why,
      ...(str(obj?.url) ? [`url=${str(obj?.url)}`] : []), ...(summary ? [`summary=${summary}`] : []),
    ].join(' ');
    const receipt: CheckReceipt = {
      id: `rcpt-${sha256Hex([o.runId ?? '', checkId, o.candidateHead, startedAt, rawJson].join('\u0000')).slice(0, 16)}`,
      checkId,
      definitionDigest: digestOf({ kind: 'ci', provider: o.provider, workflow: o.expectedWorkflow ?? null }),
      candidateHead: o.candidateHead,
      state,
      exitCode: null,
      durationMs: startedMs !== undefined && completedMs !== undefined ? Math.max(0, completedMs - startedMs) : 0,
      environment: { platform: `ci:${o.provider}`, node: 'n/a', cwd: str(obj?.url) ?? '' },
      startedAt,
      outputDigest: sha256Hex(rawJson),
      outputExcerpt: redactSecrets(detail).slice(-4000),
    };
    if (cause) receipt.cause = cause;
    return ok(receipt);
  };

  if (raw === null || raw === undefined || (obj && (obj.error !== undefined || obj.unreachable === true || obj.status === 'unreachable'))) {
    return make('blocked', 'ci_unreachable', 'CI result unreachable');
  }
  if (!obj) return make('blocked', 'malformed_result', 'CI result is not an object');

  const provider = str(obj.provider);
  const headSha = str(obj.headSha);
  const status = str(obj.status);
  if (!provider || !headSha || !status) return make('blocked', 'malformed_result', 'CI result missing provider, headSha or status');

  if (provider !== o.provider || (o.expectedWorkflow !== undefined && obj.workflow !== o.expectedWorkflow)) {
    return make('blocked', 'ci_identity_mismatch', 'CI provider or workflow is not the configured one');
  }
  if (headSha !== o.candidateHead) return make('blocked', 'ci_wrong_revision', 'CI ran on a different revision than the candidate');
  if (PENDING_STATUSES.has(status)) return make('blocked', 'ci_pending', 'CI run has not completed');
  if (status !== 'completed') return make('blocked', 'malformed_result', `unknown CI status "${status}"`);

  const conclusion = str(obj.conclusion);
  if (conclusion && FAIL_CONCLUSIONS.has(conclusion)) return make('fail', 'exit_nonzero', `CI concluded ${conclusion}`);
  if (conclusion === 'action_required') return make('blocked', 'ci_pending', 'CI awaits action');
  if (conclusion !== 'success') return make('blocked', 'malformed_result', `CI conclusion "${conclusion ?? 'none'}" is not a pass`);

  if (completedMs === undefined) return make('blocked', 'malformed_result', 'completed CI result has no valid completedAt');
  const age = o.now.getTime() - completedMs;
  if (age < -FUTURE_SKEW_MS) return make('blocked', 'malformed_result', 'CI completedAt is in the future');
  if (age > o.maxAgeMs) return make('blocked', 'ci_stale', `stale: CI result is older than ${o.maxAgeMs}ms`);
  return make('pass', undefined, 'CI concluded success');
}
