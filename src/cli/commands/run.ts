import { runSlice } from '../../controller/index.ts';
import type { RunOutcome } from '../../controller/index.ts';
import { describeOutcome } from '../outcome.ts';
import { readMap } from '../../plan/index.ts';
import { projectStatus } from '../../status/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore, readEvents } from '../project.ts';
import { renderTrial, trialRun } from '../trial.ts';
import { refusedForUnsignedPlan, signatureCheck, verifiedApprovals } from '../approvals.ts';
import { refusedForRequirements, requirementsEvidenceFor } from '../requirementsGate.ts';
import { judgeProviderFor, judgeSuitesFor } from '../judgeGate.ts';
import { boundaryConfirmationLines, boundaryEvidenceFor, refusedForBoundary } from '../boundary.ts';
import { refusedForPack } from '../packGate.ts';
import { openGateRun } from '../../recovery/runs.ts';
import { resolveRunner } from '../runner.ts';
import type { Mode } from '../../domain/types.ts';
import { MAP_FILE } from './plan.ts';

export const usage = [
  'usage: arcfactory run <sliceId> [--mode guided|autonomous] [--yes-risk] [--trial [--json]]',
  '',
  'Runs one dependency-ready slice: isolated maker, observed checks, fresh checker, bounded repair.',
  'It executes the role runner and your configured checks on this machine, so it needs a typed "yes" on a terminal or --yes-risk.',
  'When the map opts in to the requirements ledger, the requirements must also be approved for their current content (arcfactory requirements approve); otherwise it refuses before anything starts (exit 1).',
  'Autonomous mode, and any run in a project that declares repositoryClass internal, client or public, also needs a current passing boundary receipt for this exact runner',
  '(arcfactory boundary-check --yes-risk); without one it refuses before anything starts (exit 1). Otherwise the confirmation says the boundary is not verified.',
  '--trial is a dry run: it makes every check a real run makes and prints what a real run would do or why it would be refused, labelled as simulated. It launches no role and no check,',
  'creates no worktree and state directory and writes no event. Exit 0: a real run would start. Exit 2: a real run would be refused now.',
  'It never merges, deploys or pushes. Exit 0: ready for owner review. Exit 2: blocked or waiting on a decision. Exit 1: error.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { mode: { type: 'string' }, 'yes-risk': { type: 'boolean' }, trial: { type: 'boolean' }, json: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const sliceId = p.positionals[0];
  if (!sliceId) return usageError(io, 'run needs a slice id (see "arcfactory status")', usage);
  const mode = p.values.mode ?? 'guided';
  if (mode !== 'guided' && mode !== 'autonomous') return usageError(io, '--mode must be guided or autonomous', usage);

  const ctx = await loadProject(io, 'run');
  if (!ctx) return 1;
  const mapResult = await readMap(ctx.repoRoot);
  if (!mapResult.ok) {
    return reportFailure(io, { error: mapResult.errors.join('; '), stage: 'run', workChanged: 'no', next: `Create or fix ${MAP_FILE} ("arcfactory start", then "arcfactory plan validate").` });
  }
  const map = mapResult.value;
  if (!map.slices.some((s) => s.id === sliceId)) {
    return reportFailure(io, { error: `slice ${sliceId} is not in ${MAP_FILE} (slices: ${map.slices.map((s) => s.id).join(', ')})`, stage: 'run', workChanged: 'no', next: 'Run "arcfactory status" to see the next ready slice.' });
  }
  if (p.values.json === true && p.values.trial !== true) return usageError(io, '--json is only for --trial', usage);
  if (p.values.trial === true) {
    const seenEvents = readEvents(io, ctx, 'run');
    if (!seenEvents) return 1;
    const report = await trialRun(io, ctx, map, seenEvents, sliceId, mode);
    io.stdout.write(p.values.json === true ? `${JSON.stringify(report, null, 2)}\n` : renderTrial(report));
    return report.refusals.length > 0 ? 2 : 0;
  }
  const runner = resolveRunner(io, ctx, 'run');
  if (!runner) return 1;

  const store = openStore(io, ctx, 'run');
  if (!store) return 1;
  const events = store.read();
  if (!events.ok) return reportFailure(io, { error: events.errors.join('; '), stage: 'run', workChanged: 'no', next: 'Run "arcfactory resume --inspect" to see the run log state.' });
  // A run stopped at an open gate (or a planned owner stop) is not finished: the approval is bound to that run and its candidate.
  const gateRun = openGateRun(events.value, sliceId);
  if (gateRun) {
    return reportFailure(io, {
      error: `slice ${sliceId} has run ${gateRun} stopped at an open gate or planned owner stop; a new run would not carry its approval`, stage: 'run', workChanged: 'no',
      next: 'Approve what is waiting ("arcfactory status" lists it, then "arcfactory approve <id> --as \"<Name>\""), then run "arcfactory resume" to continue that run.',
    });
  }
  const now = io.clock.now().toISOString();
  const ledger = verifiedApprovals(ctx, events.value, store);
  if (refusedForUnsignedPlan(io, map, ledger, 'run')) return 1;
  // An opted-in requirements ledger: the requirements must be approved for their CURRENT content before a maker may start (before any prompt).
  const requirementsSeen = requirementsEvidenceFor(ctx, map, ledger);
  if (refusedForRequirements(io, ctx, map, requirementsSeen, 'run')) return 1;
  // The binding sections of the briefs must fit the context budget (contextBudgetBytes): refused here with the minimum, before any prompt.
  if (await refusedForPack(io, ctx, map, events.value, sliceId, requirementsSeen, 'run')) return 1;
  // ADR-004 conditions 2 and 3: autonomous runs, and any run on an internal, client or public repository, need a current passing boundary receipt.
  const seen = boundaryEvidenceFor(io, ctx, events.value);
  if (refusedForBoundary(io, ctx, mode, seen, 'run')) return 1;
  const status = projectStatus({ map, policy: ctx.policy, events: events.value, now, signatureCheck: signatureCheck(ctx) });

  const required = ctx.policy.checks.filter((c) => c.required && map.slices.find((s) => s.id === sliceId)!.checkIds.includes(c.id));
  const confirmed = await confirmAction(io, [
    `Run slice ${sliceId} in ${mode} mode on ${map.projectId}.`,
    `Role runner: ${runner.describe}`,
    ...boundaryConfirmationLines(ctx, mode, seen),
    `Checks that will execute on this machine: ${required.map((c) => c.id).join(', ') || 'none'}`,
    'It never merges, deploys or pushes; the result is at most "ready for owner review".',
  ], { yes: p.values['yes-risk'] === true, question: 'Run it?' });
  if (confirmed !== 'confirmed') {
    return reportFailure(io, {
      error: `run of slice ${sliceId} was not confirmed; nothing started`, stage: 'run', workChanged: 'no',
      next: confirmed === 'no_terminal' ? `Run it on a terminal and type "yes", or add --yes-risk: arcfactory run ${sliceId} --yes-risk.` : `Run "arcfactory run ${sliceId}" again and type "yes" when you mean it.`,
    });
  }

  // Typing "yes" can take a while: the controller gets the evidence as of now, and refuses if the receipt lapsed in the meantime.
  const afterConfirm = store.read();
  const boundary = boundaryEvidenceFor(io, ctx, afterConfirm.ok ? afterConfirm.value : events.value);
  const freshLedger = verifiedApprovals(ctx, afterConfirm.ok ? afterConfirm.value : events.value, null);
  const requirements = requirementsEvidenceFor(ctx, map, freshLedger);
  const judgeSuites = judgeSuitesFor(ctx, freshLedger);
  const judgeProvider = judgeProviderFor(io, ctx);
  let outcome: RunOutcome;
  try {
    outcome = await runSlice({
      repoRoot: ctx.repoRoot, stateDir: ctx.stateDir, store, policy: ctx.policy, map, runner: runner.runner, clock: io.clock, mode,
      isAuthentic: ledger.isAuthentic, planApprovals: ledger.planApprovals, boundary, ...(requirements ? { requirements } : {}), ...(io.ids ? { ids: io.ids } : {}), ...(io.ci ? { ci: io.ci } : {}),
      ...(judgeProvider ? { judge: judgeProvider } : {}), ...(judgeSuites ? { judgeSuites } : {}),
    }, { sliceId, approvals: ledger.approvals, doneSliceIds: status.slices.doneIds });
  } catch (e) {
    return reportFailure(io, { error: `run failed: ${(e as Error).message}`, stage: 'run', workChanged: 'unknown', next: 'Run "arcfactory resume --inspect" to see what the run log and workspace hold before retrying.' });
  }
  io.stdout.write(describeOutcome(outcome, mode));
  return outcome.label === 'ready_for_owner_review' ? 0 : 2;
}
