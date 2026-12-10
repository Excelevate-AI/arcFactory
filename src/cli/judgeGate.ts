import type { ApprovalLedger } from '../policy/index.ts';
import { createDockerJudgeProvider } from '../judge/docker-provider.ts';
import type { JudgeProvider } from '../judge/provider.ts';
import type { Io } from './io.ts';
import { gatherJudgeSuite } from '../judge/evidence.ts';
import type { JudgeSuiteEvidence } from '../judge/evidence.ts';
import type { JudgeLabels } from '../requirements/coverage.ts';
import type { ProjectCtx } from './project.ts';

/**
 * What the private state directory and the signed records say about every hidden suite a judge check of this recipe names, by suite id, or undefined
 * when the recipe has no judge check. Read-only; the ledger is the one the caller already verified.
 */
export function judgeSuitesFor(ctx: ProjectCtx, ledger: ApprovalLedger): Record<string, JudgeSuiteEvidence> | undefined {
  const ids = [...new Set(ctx.policy.checks.flatMap((c) => (c.kind === 'judge' && c.judge ? [c.judge.suiteId] : [])))];
  if (ids.length === 0) return undefined;
  const out: Record<string, JudgeSuiteEvidence> = {};
  for (const suiteId of ids) out[suiteId] = gatherJudgeSuite({ stateDir: ctx.stateDir, projectId: ctx.policy.projectId, suiteId, ledger });
  return out;
}

/** For each judge check, the requirement ids of its suite when that suite is approved as it stands now. Display evidence for the requirements ledger. */
export function judgeLabelsFor(ctx: ProjectCtx, suites: Record<string, JudgeSuiteEvidence> | undefined): JudgeLabels | undefined {
  if (!suites) return undefined;
  const out: Record<string, string[]> = {};
  for (const c of ctx.policy.checks) {
    if (c.kind !== 'judge' || !c.judge) continue;
    const ev = suites[c.judge.suiteId];
    out[c.id] = ev?.state === 'approved' ? [...ev.requirements] : [];
  }
  return out;
}

/** The judge for a run: the injected one, else the Docker judge, and only when the recipe has a judge check (so other projects never touch Docker). */
export function judgeProviderFor(io: Io, ctx: ProjectCtx): JudgeProvider | undefined {
  if (io.judge) return io.judge;
  return ctx.policy.checks.some((c) => c.kind === 'judge') ? createDockerJudgeProvider() : undefined;
}
