// Child process for the adversarial recovery tests: runs a gate-bearing slice and dies hard (exit 137) at a controller boundary.
import { runSlice, makeIdSource } from '../../src/controller/index.ts';
import { checkerPasses, makerWrites, roles, testClock } from '../controller/harness.ts';
import { approvalRecordFor } from '../../src/plan/index.ts';
import { gateMap } from './support.ts';

const cfg = JSON.parse(process.env['ARCF_CHILD'] ?? '{}') as { repoRoot: string; stateDir: string; crashAt: string; policy: unknown };
const map = gateMap();
const r = roles({ maker: makerWrites({ 'src/feature/done.txt': 'done\n', 'src/auth/session.txt': 'x\n' }, { deterministic: true }), checker: checkerPasses() });
await runSlice({
  repoRoot: cfg.repoRoot, stateDir: cfg.stateDir, policy: cfg.policy as never, map, runner: r.runner, clock: testClock(), mode: 'guided', ids: makeIdSource('c'),
  // Stands in for `plan approve` (N12): the signed record that goes with the map's approval block.
  planApprovals: [approvalRecordFor(map, map.approval!)],
  hooks: { boundary: (name) => { if (name === cfg.crashAt) process.exit(137); } },
}, { sliceId: 'S1', runId: 'run-1' });
process.exit(0);
