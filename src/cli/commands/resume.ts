import type { ControllerDeps } from '../../controller/index.ts';
import { sanitize as t } from '../../packet/index.ts';
import { readMap } from '../../plan/index.ts';
import type { Blocker, InspectReport, ResumeOutcome } from '../../recovery/index.ts';
import { parseOrUsage } from '../args.ts';
import { confirmAction } from '../confirm.ts';
import { failureText, reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { describeOutcome, exitFor } from '../outcome.ts';
import { loadProject, openStore } from '../project.ts';
import { refusedForUnsignedPlan, signatureCheck, verifiedApprovals } from '../approvals.ts';
import { refusedForRequirements, requirementsEvidenceFor } from '../requirementsGate.ts';
import { judgeProviderFor, judgeSuitesFor } from '../judgeGate.ts';
import { boundaryConfirmationLines, boundaryEvidenceFor, refusedForBoundary } from '../boundary.ts';
import { resolveRunner } from '../runner.ts';
import type { Mode } from '../../domain/types.ts';
import { MAP_FILE } from './plan.ts';

export const usage = [
  'usage: arcfactory resume [--inspect] [--run <runId>] [--yes-risk]',
  '',
  'Reconciles the real workspace, branch and effects of an interrupted run before replaying anything.',
  '--inspect only reports; it changes nothing and makes no model call. Without it, resume needs a typed "yes" on a terminal or --yes-risk,',
  'because it runs the role runner and your configured checks again. An external effect of unknown outcome stays blocked (exit 2).',
  'When the map opts in to the requirements ledger it also needs the requirements approved for their current content, as `run` does.',
  'It needs the same boundary receipt `run` does for the mode the run started in (see "arcfactory run --help").',
].join('\n');

function describeReport(r: InspectReport | ResumeOutcome): string {
  // The recovery report keeps state "resumable" beside a blocker; the owner must read it as blocked.
  const state = r.blockers.length > 0 ? 'blocked' : r.state;
  const out = [`RUN: ${r.runId === '' ? 'none' : t(r.runId)} (${state})`];
  for (const e of r.reconciled) out.push(`reconciled: ${t(e.kind)} ${t(e.target)}: ${t(e.action)} (${t(e.detail)})`);
  for (const b of r.blockers) out.push(`blocked: ${t(b.what)}`, `  next: ${t(b.instruction)}`);
  if (r.candidate) out.push(`Candidate: ${r.candidate.head.slice(0, 7)} (${r.candidate.preserved ? 'preserved' : 'not preserved'}${r.candidate.invalidated ? ', invalidated' : ''})`);
  if (r.state !== 'resumed') out.push(`Next: ${t(r.blockers[0]?.instruction ?? r.safeNextAction)}`);
  return `${out.join('\n')}\n`;
}

function reportBlocked(io: Io, b: Blocker, candidate: string | null): number {
  io.stderr.write(failureText({ error: b.what, stage: b.stage, workChanged: b.workChanged ? 'yes' : 'no', candidate, next: b.instruction }));
  return 2;
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { inspect: { type: 'boolean' }, run: { type: 'string' }, 'yes-risk': { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'resume');
  if (!ctx) return 1;
  const mapResult = await readMap(ctx.repoRoot);
  if (!mapResult.ok) {
    return reportFailure(io, { error: mapResult.errors.join('; '), stage: 'resume', workChanged: 'no', next: `Fix ${MAP_FILE}, then run "arcfactory resume --inspect".` });
  }
  const inspecting = p.values.inspect === true;
  const never = { run: () => { throw new Error('inspect never invokes a role'); } };
  const deps: ControllerDeps = {
    repoRoot: ctx.repoRoot, stateDir: ctx.stateDir, policy: ctx.policy, map: mapResult.value, runner: never, clock: io.clock, mode: 'guided',
    ...(io.ids ? { ids: io.ids } : {}), ...(io.ci ? { ci: io.ci } : {}),
  };
  const opts = p.values.run ? { runId: p.values.run } : {};
  let recovery: typeof import('../../recovery/index.ts');
  try {
    recovery = await import('../../recovery/index.ts');
  } catch (e) {
    return reportFailure(io, { error: `recovery is not available in this build: ${(e as Error).message}`, stage: 'resume', workChanged: 'no', next: 'Reinstall arcFactory; until then inspect the run log with "arcfactory status".' });
  }

  try {
    const report = await recovery.inspectRun(deps, opts);
    // A blocker (an effect of unknown outcome, a held lock) stops resume here, whatever state the report carries.
    if (inspecting || report.state !== 'resumable' || report.blockers.length > 0) {
      io.stdout.write(describeReport(report));
      const blocker = report.blockers[0];
      if (blocker) return reportBlocked(io, blocker, report.candidate?.head ?? null);
      return 0;
    }
    // Resume runs the runner and the checks again: it needs a runner and the same human confirmation as `run`.
    const resolved = resolveRunner(io, ctx, 'resume');
    if (!resolved) return 1;
    const store = openStore(io, ctx, 'resume');
    if (!store) return 1;
    deps.store = store;
    deps.runner = resolved.runner;
    const events = store.read();
    const mode: Mode = events.ok && events.value.find((e) => e.type === 'run.started' && e.runId === report.runId)?.data['mode'] === 'autonomous' ? 'autonomous' : 'guided';
    deps.mode = mode;
    // Before asking for a "yes": the plan must be approved by a signed record for this exact map (N12), not by the block in map.json.
    const early = verifiedApprovals(ctx, events.ok ? events.value : [], store);
    if (refusedForUnsignedPlan(io, mapResult.value, early, 'resume')) return 1;
    if (refusedForRequirements(io, ctx, mapResult.value, requirementsEvidenceFor(ctx, mapResult.value, early), 'resume')) return 1;
    // Resume launches roles again, so it needs the same boundary receipt `run` does, for the mode the run was started in.
    const seen = boundaryEvidenceFor(io, ctx, events.ok ? events.value : []);
    if (refusedForBoundary(io, ctx, mode, seen, 'resume')) return 1;
    const confirmed = await confirmAction(io, [
      `Resume run ${report.runId} on ${mapResult.value.projectId} in ${mode} mode.`,
      `Role runner: ${resolved.describe}`,
      ...boundaryConfirmationLines(ctx, mode, seen),
      'The workspace, branch and effects are reconciled first. Nothing is merged, deployed or pushed.',
    ], { yes: p.values['yes-risk'] === true, question: 'Resume it?' });
    if (confirmed !== 'confirmed') {
      return reportFailure(io, {
        error: `resume of ${report.runId} was not confirmed; nothing was resumed`, stage: 'resume', workChanged: 'no', candidate: report.candidate?.head ?? null,
        next: confirmed === 'no_terminal' ? 'Run it on a terminal and type "yes", or add --yes-risk: arcfactory resume --yes-risk.' : 'Run "arcfactory resume" again and type "yes" when you mean it.',
      });
    }
    // Human approvals come from the log through the signature-checked ledger (policy.readApprovalLedger), so an open gate closes
    // only for an exact, signed approval of this run and candidate; the same verdict goes into the controller's decisions.
    const fresh = store.read();
    const ledger = verifiedApprovals(ctx, fresh.ok ? fresh.value : events.ok ? events.value : [], store);
    deps.isAuthentic = ledger.isAuthentic;
    deps.planApprovals = ledger.planApprovals;
    deps.boundary = boundaryEvidenceFor(io, ctx, fresh.ok ? fresh.value : events.ok ? events.value : []);
    const requirements = requirementsEvidenceFor(ctx, mapResult.value, ledger);
    if (requirements) deps.requirements = requirements;
    const judgeSuites = judgeSuitesFor(ctx, ledger);
    if (judgeSuites) deps.judgeSuites = judgeSuites;
    const judgeProvider = judgeProviderFor(io, ctx);
    if (judgeProvider) deps.judge = judgeProvider;
    const outcome = await recovery.resumeRun(deps, { ...opts, approvals: ledger.approvals, isAuthentic: ledger.isAuthentic, signatureCheck: signatureCheck(ctx) });
    io.stdout.write(describeReport(outcome));
    if (outcome.outcome) {
      io.stdout.write(describeOutcome(outcome.outcome, mode));
      return exitFor(outcome.outcome);
    }
    const blocker = outcome.blockers[0];
    if (blocker) return reportBlocked(io, blocker, outcome.candidate?.head ?? null);
    return 0;
  } catch (e) {
    return reportFailure(io, { error: `resume failed: ${(e as Error).message}`, stage: 'resume', workChanged: 'unknown', next: 'Run "arcfactory resume --inspect" to see what the run log and workspace hold.' });
  }
}
