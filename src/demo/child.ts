// Child process of the safe-recovery moment. It runs the real controller on the demo repo and is killed HARD
// (process.exit(137): no finally blocks, no handlers) at a named controller boundary. Only the maker and checker
// outputs are simulated (the bridge's labelled scriptedRunner); git, files, check processes and the run log are real.
import { makeIdSource, runSlice } from '../controller/index.ts';
import { readMap } from '../plan/index.ts';
import type { PlanApprovalRecord } from '../policy/index.ts';
import type { BoundaryEvidence } from '../boundary/enforce.ts';
import { loadPolicy } from '../project/index.ts';
import { systemClock } from '../domain/types.ts';
import { authSources, withExportDestination } from './fixture.ts';
import { checkerFinds, checkerPasses, demoRunner, makerWrites } from './roles.ts';

export const CHILD_ENV = 'ARCFACTORY_DEMO_CHILD';
/** `planApprovals`: the signed plan approval the parent verified through the ledger before it started this child (N12). `boundary`: the (simulated) receipt it read back the same way. */
export interface ChildConfig { repoRoot: string; stateDir: string; runId: string; crashAt: string; planApprovals: PlanApprovalRecord[]; boundary: BoundaryEvidence }

export async function runChild(cfg: ChildConfig): Promise<void> {
  const map = await readMap(cfg.repoRoot);
  const policy = loadPolicy(cfg.repoRoot);
  if (!map.ok || !policy.ok) throw new Error('demo repo is unreadable');
  const runner = demoRunner({ makers: [makerWrites(authSources.leakySearch), makerWrites(authSources.good)], checkers: [checkerFinds(), checkerPasses()] });
  await runSlice({
    repoRoot: cfg.repoRoot, stateDir: cfg.stateDir, policy: withExportDestination(policy.value, cfg.repoRoot), map: map.value, runner,
    clock: systemClock, mode: 'autonomous', ids: makeIdSource('child'), planApprovals: cfg.planApprovals, boundary: cfg.boundary,
    hooks: { boundary: (name) => { if (name === cfg.crashAt) process.exit(137); } },
  }, { sliceId: 'S1', runId: cfg.runId });
}

const raw = process.env[CHILD_ENV];
if (raw !== undefined) {
  await runChild(JSON.parse(raw) as ChildConfig);
  process.exit(0);
}
