import { detectWeakenedTests, guardChanges, runCheck, validateCiResult } from '../checks/index.ts';
import { digestOf } from '../domain/digest.ts';
import { gitRun } from '../workspace/index.ts';
import type { Candidate, CheckDefinition, CheckReceipt } from '../domain/types.ts';
import type { Workspace } from '../workspace/index.ts';
import type { PristineView } from './pristine.ts';
import { raceAbort, throwIfAborted } from './cancel.ts';
import { remainingMs } from './invoke.ts';
import { judgeReceipt } from './judgeCheck.ts';
import { reviewPathsFor } from './review.ts';
import { boundary, emit } from './state.ts';
import type { RunState } from './state.ts';

/** 24h: a CI pass older than this is stale and never counts, unless the check's own `ci.maxAgeMs` says otherwise. */
const CI_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * AF-022: a CI result is evidence only after validateCiResult accepts it for exactly this head. A missing
 * provider or a provider failure is an unreachable result, which is blocked. The receipt is bound to the
 * configured definition so readiness can match it to the check it observes.
 */
async function ciReceipt(st: RunState, def: CheckDefinition, candidate: Candidate): Promise<CheckReceipt> {
  const ci = st.deps.ci;
  let raw: unknown = null;
  if (ci) {
    // D8: a provider that never answers must not hang the run. The deadline is the check's own timeout or the slice's
    // remaining wall clock, whichever is shorter; on expiry the call is aborted and the result is "unreachable" (blocked).
    const ms = Math.min(def.timeoutMs, remainingMs(st));
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<unknown>((resolve) => {
      timer = setTimeout(() => { abort.abort(); resolve({ error: `the CI provider ${ci.name} did not answer within ${ms}ms` }); }, ms);
      timer.unref();
    });
    try {
      raw = await Promise.race([Promise.resolve().then(() => ci.result(candidate.head, def, { signal: abort.signal })), expired]);
    } catch (e) { raw = { error: String(e) }; }
    finally { clearTimeout(timer); }
  }
  const validated = validateCiResult(raw, {
    candidateHead: candidate.head, provider: def.ci?.provider ?? ci?.name ?? 'none', now: st.deps.clock.now(), maxAgeMs: def.ci?.maxAgeMs ?? CI_MAX_AGE_MS,
    ...(def.ci?.workflow !== undefined ? { expectedWorkflow: def.ci.workflow } : {}), checkId: def.id, runId: st.runId,
  });
  if (!validated.ok) throw new Error(validated.errors.join('; '));
  return { ...validated.value, definitionDigest: digestOf(def) };
}

/** The digest of the suite the owner has approved for a judge check right now, or null when there is none. */
function judgeSuiteDigestNow(st: RunState, def: CheckDefinition): string | null {
  const ev = st.deps.judgeSuites?.[def.judge?.suiteId ?? ''];
  return ev?.state === 'approved' ? ev.digest : null;
}

/**
 * Run every required check the slice depends on against the committed bytes of the candidate head, in a pristine
 * materialization of it (never the maker's worktree). Returns null when that materialization failed; the run is then blocked.
 */
export async function runChecks(st: RunState, attempt: number, view: PristineView, candidate: Candidate): Promise<CheckReceipt[] | null> {
  const receipts: CheckReceipt[] = [];
  for (const def of st.frozen!.checks) {
    if (!def.required) continue;
    throwIfAborted(st, 'about to run checks');
    const recorded = st.input.resume?.attempt === attempt
      ? st.receipts.find((r) => r.checkId === def.id && r.candidateHead === candidate.head && r.definitionDigest === digestOf(def)
        // A judge receipt is reused only for the suite content approved now; an older suite's verdict is observed again.
        && (def.kind !== 'judge' || (r.judge !== undefined && judgeSuiteDigestNow(st, def) === r.judge.suiteDigest)))
      : undefined;
    if (recorded) { receipts.push(recorded); continue; } // observed before the crash on this exact head and definition
    let work: Promise<CheckReceipt>;
    if (def.kind === 'ci') work = ciReceipt(st, def, candidate);
    else if (def.kind === 'judge') work = judgeReceipt(st, def, candidate);
    else {
      const cwd = await view.ensure();
      if (cwd === null) return null;
      work = runCheck(def, { cwd, candidateHead: candidate.head, materializedHead: view.head, clock: st.deps.clock, runId: st.runId });
    }
    const receipt = await raceAbort(st, work, `check ${def.id} was running`, `check ${def.id} (its process stops at its ${def.timeoutMs}ms timeout at the latest)`);
    receipts.push(receipt);
    st.receipts.push(receipt);
    emit(st, 'check.receipt', { ...receipt }, { attempt });
    await boundary(st, `check.receipt:${def.id}`);
  }
  return receipts;
}

/** AF-017: tests, CI and factory files touched by the candidate, and assertions it weakened. Reads the real diff. */
export async function guardCandidate(st: RunState, ws: Workspace, candidate: Candidate): Promise<void> {
  const flagged = guardChanges(candidate.changedPaths, st.frozen!.checks);
  const diff = await gitRun(ws.dir, ['diff', '--no-renames', candidate.base, candidate.head]);
  const weakened = diff.code === 0 ? detectWeakenedTests(diff.stdout) : [`diff could not be read: ${diff.stderr.trim()}`];
  st.guard = { flagged: flagged.flagged || weakened.length > 0, paths: flagged.paths, weakened };
  st.reviewPaths = st.guard.flagged ? await reviewPathsFor(ws.dir, candidate, flagged.paths, weakened) : [];
}
