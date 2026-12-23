// `arcfactory run <slice> --trial`: a dry run of the admission side of a run. It performs every refusal check `run` performs, then says what a real run would do, and
// launches nothing: no role, no check, no worktree, no state directory, no event. Every line it prints is labelled as a simulation (nothing here is observed), because
// a trial is a prediction from the project map, the policy and the run log as they stand now, and any of them can change before a real run.
import { classifyRisk } from '../policy/index.ts';
import { planApprovalState } from '../plan/index.ts';
import { sanitize as t } from '../packet/index.ts';
import { projectStatus } from '../status/index.ts';
import type { Mode, ProjectMap, RunEvent } from '../domain/types.ts';
import { openGateRun } from '../recovery/runs.ts';
import { refusedForUnsignedPlan, signatureCheck, verifiedApprovals } from './approvals.ts';
import { boundaryEvidenceFor, refusedForBoundary } from './boundary.ts';
import { refusedForPack } from './packGate.ts';
import { refusedForRequirements, requirementsEvidenceFor } from './requirementsGate.ts';
import { resolveRunner } from './runner.ts';
import type { Io } from './io.ts';
import type { ProjectCtx } from './project.ts';

export interface TrialReport {
  simulated: true;
  sliceId: string;
  mode: Mode;
  /** Each way a real run would be refused now, in the order `run` checks them. Empty: a real run would start (after its confirmation). */
  refusals: string[];
  /** What a real run would do, in order. Present only when nothing would refuse it. */
  steps: string[];
  /** Facts a person should know before running for real. */
  notes: string[];
}

/** An Io whose output is captured, so the refusal helpers `run` uses can be called without printing. */
function capture(io: Io): { io: Io; text(): string } {
  const parts: string[] = [];
  return { io: { ...io, stdout: { write: (s: string) => parts.push(s) }, stderr: { write: (s: string) => parts.push(s) } }, text: () => parts.join('') };
}

const firstError = (text: string): string => /^error: (.*)$/m.exec(text)?.[1]?.trim() ?? text.trim().split('\n')[0] ?? 'refused';

export async function trialRun(io: Io, ctx: ProjectCtx, map: ProjectMap, events: readonly RunEvent[], sliceId: string, mode: Mode): Promise<TrialReport> {
  const slice = map.slices.find((s) => s.id === sliceId)!;
  const refusals: string[] = [];
  const notes: string[] = [];
  const ask = (label: string, refused: boolean, c: { text(): string }): void => { if (refused) refusals.push(`${label}: ${t(firstError(c.text()))}`); };

  const gateRun = openGateRun(events, sliceId);
  if (gateRun) refusals.push(`run ${t(gateRun)} is stopped at an open gate or planned owner stop; approve what is waiting, then "arcfactory resume" continues it (a new run would not carry its approval)`);
  const ledger = verifiedApprovals(ctx, events, null);
  { const c = capture(io); ask('plan', refusedForUnsignedPlan(c.io, map, ledger, 'run'), c); }
  // `run`'s own helper refuses only a map that carries an approval block; the controller refuses any product map without a signed approval for this exact revision. A trial must predict the controller.
  if (map.size === 'product') { const st = planApprovalState(map, ledger.planApprovals); if (!st.approved) refusals.push(`plan: revision ${map.revision} has no signed approval (${t(st.reason)}); a product-size slice does not start until the owner approves the plan`); }
  const requirementsSeen = requirementsEvidenceFor(ctx, map, ledger);
  { const c = capture(io); ask('requirements', refusedForRequirements(c.io, ctx, map, requirementsSeen, 'run'), c); }
  { const c = capture(io); ask('context budget', await refusedForPack(c.io, ctx, map, events, sliceId, requirementsSeen, 'run'), c); }
  const seen = boundaryEvidenceFor(io, ctx, events);
  { const c = capture(io); ask('boundary', refusedForBoundary(c.io, ctx, mode, seen, 'run'), c); }
  const runner = (() => { const c = capture(io); const r = resolveRunner(c.io, ctx, 'run'); if (!r) refusals.push(`runner: ${t(firstError(c.text()))}`); return r; })();

  const status = projectStatus({ map, policy: ctx.policy, events: [...events], now: io.clock.now().toISOString(), signatureCheck: signatureCheck(ctx) });
  const notDone = slice.dependsOn.filter((d) => !status.slices.doneIds.includes(d));
  if (notDone.length > 0) refusals.push(`dependencies: ${notDone.map((x) => t(x)).join(', ')} not ready for owner review yet`);

  const required = ctx.policy.checks.filter((c) => c.required && slice.checkIds.includes(c.id)).map((c) => c.id);
  const optional = ctx.policy.checks.filter((c) => !c.required && slice.checkIds.includes(c.id)).map((c) => c.id);
  const acceptance = map.acceptance.filter((a) => slice.acceptanceIds.includes(a.id));
  const risk = classifyRisk({ text: [slice.title, slice.goal, ...acceptance.map((a) => a.text)].join('\n'), changedPaths: slice.allowedPaths, requestedSize: map.size, job: map.job });
  if (risk.requiredGates.length > 0) notes.push(`policy gates this slice's risk class would leave open for you: ${risk.requiredGates.map((x) => t(x)).join(', ')}`);
  if (mode === 'autonomous') notes.push('autonomous mode skips gated actions, with the same permission ceiling as guided mode');
  notes.push(`bounded: at most ${ctx.policy.maxAttempts} maker attempt(s) and ${Math.round(ctx.policy.sliceWallClockMs / 60000)} minute(s) wall clock for the slice`);
  notes.push('nothing was launched, written or recorded: this is a prediction, not an observation');

  const steps = refusals.length > 0 ? [] : [
    `would admit slice ${t(sliceId)} (${t(slice.title)}) in ${mode} mode and freeze its scope: ${slice.allowedPaths.map((x) => t(x)).join(', ') || 'no paths'}`,
    `would create an isolated worktree and launch the maker through: ${t(runner?.describe ?? 'the configured runner')}`,
    `would run the required checks on the exact candidate: ${required.map((x) => t(x)).join(', ') || 'none'}${optional.length ? ` (optional: ${optional.map((x) => t(x)).join(', ')})` : ''}`,
    'would launch a separate-context checker, read-only on the candidate',
    'would repair within the caps below if the checks or checker find blockers or majors, then stop',
    'would end at most at "ready for owner review", which is not accepted, merged or deployed',
  ];
  return { simulated: true, sliceId, mode, refusals, steps, notes };
}

export function renderTrial(r: TrialReport): string {
  const out = [`TRIAL (simulated, nothing ran): slice ${t(r.sliceId)}, ${r.mode} mode`];
  if (r.refusals.length > 0) {
    out.push('A real run would be REFUSED now:');
    for (const x of r.refusals) out.push(`  refused: ${x}`);
  } else {
    out.push('A real run would START (after its typed confirmation). Predicted steps:');
    for (const s of r.steps) out.push(`  - ${s}`);
  }
  for (const n of r.notes) out.push(`note: ${n}`);
  return `${out.join('\n')}\n`;
}
