import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { invokeRole, snapshotEffects, detectUnapprovedEffects } from '../bridge/index.ts';
import type { BridgePolicy, BridgeResult, EffectViolation, InvokeOutcome, Invocation } from '../bridge/index.ts';
import { sha256Hex } from '../domain/digest.ts';
import type { Role, Stage } from '../domain/types.ts';
import { briefField } from '../pack/index.ts';
import type { Pack } from '../pack/index.ts';
import { randomIdSource } from './ids.ts';
import { raceAbort } from './cancel.ts';
import { recordPack } from './pack.ts';
import { emit } from './state.ts';
import type { RunState } from './state.ts';

/** setTimeout cannot wait longer than this; a larger value fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface RoleCall {
  role: Role;
  stage: Stage;
  attempt: number;
  inputRevision: string;
  allowedTools: string[];
  allowedPaths: string[];
  policy: BridgePolicy;
  /** Controller-written brief content for this role (workspace, findings to repair, acceptance...). */
  brief: Record<string, unknown>;
  /** The slice pack this role reads, written into the brief as its `pack` field and recorded as `pack.built` (ids and sizes, never the text). */
  pack?: Pack;
  /** Directories whose side effects (repo log, push, PR) are compared before and after. */
  watch: string[];
}

export type RoleOutcome =
  | { ok: true; result: BridgeResult; invocationId: string }
  | { ok: false; reason: string; invocationId: string; violations?: EffectViolation[]; result?: BridgeResult };

/**
 * The bridge never carries the worktree path or findings, so the controller writes them into a brief file
 * under the private state dir and references it from the invocation (ADR-002 `briefRef`).
 */
function writeBrief(st: RunState, call: RoleCall, invocationId: string): Invocation['briefRef'] {
  const dir = join(st.deps.stateDir, 'briefs');
  mkdirSync(dir, { recursive: true });
  const text = JSON.stringify({ runId: st.runId, sliceId: st.input.sliceId, attempt: call.attempt, role: call.role, ...call.brief, ...(call.pack ? { pack: briefField(call.pack) } : {}) }, null, 2) + '\n';
  const path = join(dir, `${st.runId}-${call.role}-${call.attempt}.json`);
  writeFileSync(path, text, 'utf8');
  return { path, digest: sha256Hex(text) };
}

/** Milliseconds left of the slice wall clock (at least 1). */
export function remainingMs(st: RunState): number {
  const elapsed = st.deps.clock.now().getTime() - st.startedAt.getTime();
  return Math.min(MAX_TIMER_MS, Math.max(1, st.deps.policy.sliceWallClockMs - elapsed));
}

/**
 * The slice's remaining wall clock bounds one role call. The timer is unref'd and cleared on completion so a
 * cancelled or hung call can never keep the process alive.
 */
function withDeadline(work: Promise<InvokeOutcome>, ms: number, role: Role, onExpire: () => void): Promise<InvokeOutcome> {
  return new Promise<InvokeOutcome>((resolve, reject) => {
    const timer = setTimeout(() => {
      onExpire(); // D9: tell the runner to stop its process before the call is reported blocked
      resolve({ ok: false, blocked: { kind: 'timeout', reason: `${role} exceeded the slice wall clock (${ms}ms left)` } });
    }, ms);
    timer.unref();
    work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Invoke one role through the bridge, recording role.invoked / role.result and any unapproved side effect. */
export async function callRole(st: RunState, call: RoleCall): Promise<RoleOutcome> {
  const { deps } = st;
  const invocationId = (deps.ids ?? randomIdSource).next('invocation');
  const invocation: Invocation = {
    schemaVersion: 1, invocationId, job: deps.map.job, size: deps.map.size,
    briefRef: writeBrief(st, call, invocationId), role: call.role, stage: call.stage,
    allowedTools: call.allowedTools, allowedPaths: call.allowedPaths, inputRevision: call.inputRevision,
    policy: call.policy, pinnedArcstackVersion: deps.policy.arcstackVersion,
  };
  const before = await Promise.all(call.watch.map((d) => snapshotEffects(d)));
  if (call.pack) recordPack(st, call.pack, call.attempt);
  emit(st, 'role.invoked', { role: call.role, invocationId, inputRevision: call.inputRevision, policy: call.policy }, { attempt: call.attempt });
  // The call's own abort signal: fired on wall-clock expiry and on run cancellation, so the runner can stop its process.
  const stop = new AbortController();
  const onRunAbort = () => stop.abort();
  if (deps.signal?.aborted) stop.abort(); else deps.signal?.addEventListener('abort', onRunAbort, { once: true });
  let invoked: InvokeOutcome;
  try {
    invoked = await raceAbort(
      st, withDeadline(invokeRole(deps.runner, invocation, { pinnedVersion: deps.policy.arcstackVersion, signal: stop.signal }), remainingMs(st), call.role, () => stop.abort()),
      `${call.role} was running`, `${call.role} role invocation ${invocationId} (asked to stop; a runner that ignores the request may still be running)`,
    );
  } finally { deps.signal?.removeEventListener('abort', onRunAbort); }
  const after = await Promise.all(call.watch.map((d) => snapshotEffects(d)));

  const violations: EffectViolation[] = [];
  for (let i = 0; i < call.watch.length; i++) {
    for (const v of await detectUnapprovedEffects(before[i]!, after[i]!, call.policy)) {
      if (!violations.some((x) => x.kind === v.kind && x.detail === v.detail)) violations.push(v);
    }
  }
  const base = { role: call.role, invocationId, ...(violations.length > 0 ? { violations } : {}) };
  if (!invoked.ok) {
    emit(st, 'role.result', { ...base, ok: false, blocked: invoked.blocked }, { attempt: call.attempt });
    return { ok: false, invocationId, reason: `${call.role} blocked (${invoked.blocked.kind}): ${invoked.blocked.reason}`, ...(violations.length ? { violations } : {}) };
  }
  const r = invoked.result;
  emit(st, 'role.result', { ...base, ok: true, status: r.status, contextId: r.contextId, ...(r.candidateHead ? { candidateHead: r.candidateHead } : {}), ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}) }, { attempt: call.attempt });
  if (r.usage) emit(st, 'role.usage', { role: call.role, invocationId, ...r.usage }, { attempt: call.attempt });
  if (violations.length > 0) {
    return { ok: false, invocationId, result: r, violations, reason: `${call.role} caused unapproved effects: ${violations.map((v) => `${v.kind} (${v.detail})`).join('; ')}` };
  }
  if (r.status !== 'ok') {
    return { ok: false, invocationId, result: r, reason: `${call.role} reported ${r.status}${r.blockedReason ? `: ${r.blockedReason}` : ''}` };
  }
  return { ok: true, result: r, invocationId };
}

/** What this run has recorded as model spend so far, in USD, summed from its `role.usage` events (so a resumed run keeps its total). */
export function runSpentUsd(st: RunState): number {
  const read = st.store.readRun(st.runId);
  if (!read.ok) return 0;
  return read.value.filter((e) => e.type === 'role.usage').reduce((sum, e) => sum + (typeof e.data['estimatedUsd'] === 'number' ? e.data['estimatedUsd'] : 0), 0);
}
