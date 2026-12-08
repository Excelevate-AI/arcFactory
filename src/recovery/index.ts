import { runSlice, workspaceDirFor } from '../controller/index.ts';
import type { ControllerDeps } from '../controller/index.ts';
import type { RunEvent } from '../domain/types.ts';
import type { Result } from '../domain/result.ts';
import { readApprovalLedger } from '../policy/index.ts';
import { openRunLogReadOnly, openRunStore } from '../store/index.ts';
import type { LockHolder, LockStatus, RunStore } from '../store/index.ts';
import { deriveProgress, pendingEffectsOf } from './progress.ts';
import { stateDirBlocker } from './preflight.ts';
import { worktreeFacts } from './worktree.ts';
import { planCandidateWork } from './candidate.ts';
import type { CandidateWork } from './candidate.ts';
import { detectDrift } from './drift.ts';
import { reconcileEffect } from './reconcile.ts';
import type { Reconciliation } from './reconcile.ts';
import { locateRun } from './runs.ts';
import type { InspectReport, ProviderProbe, ResumeOptions, ResumeOutcome } from './types.ts';

export type * from './types.ts';

function describeHolder(h: LockHolder): string {
  return `owner "${h.owner}" (run ${h.runId}, pid ${h.pid} on ${h.host}, since ${h.acquiredAt})`;
}

/** Lock state without opening (and so possibly repairing) the store: a store opened only to look would write. */
function inspectLock(deps: ControllerDeps): LockStatus {
  return openRunLogReadOnly(deps.stateDir, deps.clock).inspectWriterLock();
}

/** Default readback: nothing is available, so every external effect stays unknown and blocked (NFR-04). */
const noProbe: ProviderProbe = { pushedRef: () => 'unknown', prExists: () => 'unknown' };

const NOTHING = 'No unfinished run exists. Start a slice with "arcfactory run <slice-id>".';
const finishedText = (runId: string): string => `Run ${runId} already finished. Review its candidate, or start the next slice with "arcfactory run <slice-id>".`;

/** Read the log without writing: a torn tail is ignored, never truncated (the inspector must not change state). */
function readEvents(deps: ControllerDeps): Result<RunEvent[]> {
  if (deps.store) return deps.store.read();
  return openRunLogReadOnly(deps.stateDir, deps.clock).read();
}

function empty(runId: string, state: InspectReport['state'], safeNextAction: string): InspectReport {
  return { runId, state, reconciled: [], blockers: [], candidate: null, safeNextAction };
}

interface Analysis {
  report: InspectReport;
  steps: Reconciliation[];
  work: CandidateWork | null;
  open: { runId: string; sliceId: string; events: RunEvent[] } | null;
}

/** Everything resume would learn from reality, without changing any of it. */
interface Writers {
  confirm: (key: string, data: Record<string, unknown>) => void;
  markUnknown: (key: string, data: Record<string, unknown>) => void;
}
const readOnly: Writers = { confirm: () => {}, markUnknown: () => {} };

async function analyze(deps: ControllerDeps, opts: ResumeOptions, writers: Writers, holdsLock = false, reconcile = true): Promise<Analysis> {
  const unsafe = stateDirBlocker(deps.repoRoot, deps.stateDir);
  if (unsafe) return { report: { ...empty(opts.runId ?? '', 'blocked', unsafe.instruction), blockers: [unsafe] }, steps: [], work: null, open: null };
  const events = readEvents(deps);
  if (!events.ok) throw new Error(events.errors.join('; '));
  const found = locateRun(events.value, opts.runId);
  if (found.kind === 'none') return { report: empty(found.runId, 'nothing_to_resume', NOTHING), steps: [], work: null, open: null };
  if (found.kind === 'finished') return { report: empty(found.runId, 'already_finished', finishedText(found.runId)), steps: [], work: null, open: null };

  const report = empty(found.runId, 'resumable', `Run "arcfactory resume" to continue ${found.runId}.`);
  const lock: LockStatus = holdsLock ? { state: 'free' } : deps.store ? deps.store.inspectWriterLock() : inspectLock(deps);
  if (lock.state === 'held' || lock.state === 'unreadable') {
    const holder = lock.state === 'held' ? describeHolder(lock.holder) : lock.error;
    const instruction = lock.state === 'held'
      ? `Wait for ${holder} to finish or stop it, then run "arcfactory resume".`
      : `Confirm no run is active, remove the unreadable writer lock by hand, then run "arcfactory resume".`;
    report.blockers.push({ kind: 'writer_lock', stage: 'lock', workChanged: false, what: `the writer lock is held by ${holder}`, instruction });
    report.state = 'blocked';
    report.safeNextAction = instruction;
    return { report, steps: [], work: null, open: { runId: found.runId, sliceId: found.sliceId, events: found.events } };
  }

  if (lock.state === 'stale') report.safeNextAction = `Run "arcfactory resume" to continue ${found.runId} (the writer lock of the dead process will be taken over).`;
  if (!reconcile) return { report, steps: [], work: null, open: { runId: found.runId, sliceId: found.sliceId, events: found.events } };
  const progress = deriveProgress(found.events);
  const steps: Reconciliation[] = [];
  for (const effect of pendingEffectsOf(found.events)) {
    steps.push(await reconcileEffect({ repoRoot: deps.repoRoot, ...writers, probe: opts.probe ?? noProbe, base: progress.frozen?.base ?? null }, effect));
  }
  const dir = workspaceDirFor(deps.stateDir, found.runId, progress.attempt);
  const work = await planCandidateWork({ repoRoot: deps.repoRoot, dir, runId: found.runId, sliceId: found.sliceId, progress, append: (e) => { deps.store?.append(e); } });
  report.reconciled = steps.map((s) => s.entry);
  for (const s of steps) if (s.blocker) report.blockers.push(s.blocker);
  report.blockers.push(...await detectDrift(deps.repoRoot, progress));
  if (report.blockers[0]) { report.state = 'blocked'; report.safeNextAction = report.blockers[0].instruction; }
  return { report, steps, work, open: { runId: found.runId, sliceId: found.sliceId, events: found.events } };
}

/** Read-only reconciliation report (`arcfactory status` and dry-run). Never writes. */
export async function inspectRun(deps: ControllerDeps, opts: ResumeOptions = {}): Promise<InspectReport> {
  return (await analyze(deps, opts, readOnly)).report;
}

export async function resumeRun(deps: ControllerDeps, opts: ResumeOptions = {}): Promise<ResumeOutcome> {
  const peek = await analyze(deps, opts, readOnly, false, false);
  if (peek.report.state !== 'resumable') return { ...peek.report, state: peek.report.state as ResumeOutcome['state'] };

  let store: RunStore | undefined = deps.store;
  if (!store) {
    const opened = openRunStore(deps.stateDir, deps.clock);
    if (!opened.ok) throw new Error(opened.errors.join('; '));
    store = opened.value;
  }
  const runId = peek.report.runId;
  const previous = store.inspectWriterLock();
  const lock = store.acquireWriterLock({ runId, owner: 'recovery', takeOverStale: previous.state === 'stale' });
  if (!lock.ok) throw new Error(lock.errors.join('; '));
  let handedOver = false;
  try {
    if (previous.state === 'stale') {
      store.append({ type: 'note', runId, data: { kind: 'stale_lock_taken_over', previous: { runId: previous.holder.runId, owner: previous.holder.owner, pid: previous.holder.pid } } });
    }
    // Approvals: those handed in, else those the run log holds, read through the ledger (never raw event data).
    const logged = store.read();
    const ledger = logged.ok ? readApprovalLedger(logged.value, opts.signatureCheck) : null;
    const approvals = opts.approvals ?? ledger?.approvals ?? [];
    // Approvals handed in by the caller are the caller's responsibility (the CLI verified them); only log-derived ones get the ledger's verdict.
    const isAuthentic = opts.isAuthentic ?? deps.isAuthentic ?? (opts.approvals ? undefined : ledger?.isAuthentic);
    // The plan approval the caller already verified wins; else the one the log holds, read through the same ledger.
    const planApprovals = deps.planApprovals ?? ledger?.planApprovals;
    const live: ControllerDeps = { ...deps, store, ...(isAuthentic ? { isAuthentic } : {}), ...(planApprovals ? { planApprovals } : {}) };
    const writers: Writers = { confirm: (key, data) => { store.confirm(key, data); }, markUnknown: (key, data) => { store.markUnknown(key, data); } };
    const analysis = await analyze(live, opts, writers, true);
    for (const step of analysis.steps) await step.apply?.();
    const open = analysis.open!;
    const progress = deriveProgress(open.events);
    if (analysis.report.blockers.length > 0) return await blockRun(store, analysis, open.sliceId, deps);
    const worked = analysis.work ? await analysis.work.apply() : null;
    if (worked?.invalidated) { progress.candidate = null; progress.checkerResult = null; }
    if (worked) analysis.report.candidate = { head: progress.candidate?.head ?? '', preserved: worked.preserved, invalidated: worked.invalidated };
    const facts = progress.frozen ? await worktreeFacts(deps.repoRoot, workspaceDirFor(deps.stateDir, runId, progress.attempt), progress.frozen.base) : null;
    const workspaceReady = facts !== null && facts.exists && facts.registered && facts.descendsFromBase;
    handedOver = true;
    const outcome = await runSlice(live, {
      sliceId: open.sliceId, runId, doneSliceIds: [], approvals,
      resume: {
        lock: lock.value, startedAt: progress.startedAt, attempt: progress.attempt, workspaceReady,
        recapture: worked?.invalidated === true, makerContextIds: progress.makerContextIds,
        receipts: progress.receipts, sightings: progress.sightings, checkerResult: progress.checkerResult,
        ...(progress.maker ? { maker: progress.maker } : {}),
        ...(progress.candidate ? { candidate: progress.candidate } : {}),
        ...(progress.repair ? { repair: progress.repair } : {}),
        ...(progress.frozen ? { frozen: progress.frozen } : {}),
      },
    });
    const candidate = outcome.candidate
      ? { head: outcome.candidate.head, preserved: analysis.report.candidate?.preserved ?? false, invalidated: analysis.report.candidate?.invalidated ?? false }
      : null;
    return { ...analysis.report, candidate, state: 'resumed', outcome };
  } finally {
    if (!handedOver) lock.value.release();
  }
}

/** Leave the run open and tell status the one safe next action: one `note`, one `decision.queued` per blocker. */
async function blockRun(store: RunStore, analysis: Analysis, sliceId: string, deps: ControllerDeps): Promise<ResumeOutcome> {
  const { report } = analysis;
  const runId = report.runId;
  const existing = store.readRun(runId);
  const queued = new Set(existing.ok ? existing.value.filter((e) => e.type === 'decision.queued').map((e) => String(e.data['id'])) : []);
  const owner = deps.map.slices.find((s) => s.id === sliceId)?.owner;
  for (const b of report.blockers) {
    const id = `reconcile:${b.key ?? b.kind}`;
    if (queued.has(id)) continue;
    store.append({ type: 'note', runId, sliceId, data: { kind: 'resume_blocked', stage: b.stage, workChanged: b.workChanged, what: b.what, ...(b.key ? { key: b.key } : {}) } });
    store.append({ type: 'decision.queued', runId, sliceId, data: { id, question: b.instruction, ...(owner ? { owner } : {}) } });
  }
  const held = deriveProgress(analysis.open!.events).candidate;
  return { ...report, candidate: held ? { head: held.head, preserved: false, invalidated: false } : null, state: 'blocked' };
}
