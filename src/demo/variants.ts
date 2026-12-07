// Side runs of the same real controller on fresh fictional repos, in-process (no kill): the variant where the real
// configured test catches the seeded leak, and the blocked cases. Only the role outputs are simulated.
import { join } from 'node:path';
import { makeIdSource, runSlice } from '../controller/index.ts';
import type { ControllerDeps, RunOutcome } from '../controller/index.ts';
import type { CheckReceipt, Clock, RunEvent } from '../domain/types.ts';
import { readMap } from '../plan/index.ts';
import { loadPolicy } from '../project/index.ts';
import { openRunStore } from '../store/index.ts';
import type { DemoRepoOptions } from './fixture.ts';
import { authSources, createDemoRepo } from './fixture.ts';
import type { Step } from './roles.ts';
import { checkerPasses, demoRunner, makerWrites } from './roles.ts';
import type { RoleRunner } from '../bridge/index.ts';
import { readFileSync } from 'node:fs';
import { projectStatus, renderStatus } from '../status/index.ts';

export const states = (rs: CheckReceipt[]): [string, string][] => rs.map((r) => [r.checkId, r.state]);

export interface SideRun { outcome: RunOutcome; events: RunEvent[]; receipts: CheckReceipt[]; statusText: string; readyClaim: string; packetText: string; packetStatus: string }

async function sideRun(dir: string, name: string, clock: Clock, runner: RoleRunner, repoOpts: DemoRepoOptions = {}): Promise<SideRun> {
  const repo = await createDemoRepo(join(dir, name, 'repo'), repoOpts);
  const stateDir = join(dir, name, 'state');
  const map = await readMap(repo.root);
  const policy = loadPolicy(repo.root);
  if (!map.ok || !policy.ok) throw new Error('demo repo is unreadable');
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const store = opened.value;
  const deps: ControllerDeps = {
    repoRoot: repo.root, stateDir, store, policy: policy.value, map: map.value, runner, clock, mode: 'autonomous', ids: makeIdSource(name),
  };
  const outcome = await runSlice(deps, { sliceId: 'S1', runId: `${name}-run-1` });
  const read = store.read();
  if (!read.ok) throw new Error(read.errors.join('; '));
  const status = projectStatus({ map: map.value, policy: policy.value, events: read.value, now: clock.now().toISOString() });
  const packetDir = outcome.packet?.dir;
  return {
    outcome, events: read.value, receipts: read.value.filter((e) => e.type === 'check.receipt').map((e) => e.data as unknown as CheckReceipt),
    statusText: renderStatus(status), readyClaim: status.ready.claim,
    packetText: packetDir ? readFileSync(join(packetDir, 'proof-packet.md'), 'utf8') : '',
    packetStatus: packetDir ? (JSON.parse(readFileSync(join(packetDir, 'proof-packet.json'), 'utf8')) as { status: string }).status : 'none',
  };
}

/** The seeded leak is in the direct read, which the configured tenant-denial check exercises: the real check fails. */
export function realCheckCatches(dir: string, clock: Clock): Promise<SideRun> {
  return sideRun(dir, 'variant-real-check', clock, demoRunner({ makers: [makerWrites(authSources.leakyRead), makerWrites(authSources.good)], checkers: [checkerPasses()] }));
}

/** The test runner for CHK-tenant-denial does not exist on this machine: the receipt is blocked, never pass. */
export function testRunnerFault(dir: string, clock: Clock): Promise<SideRun> {
  return sideRun(dir, 'blocked-test-runner', clock, demoRunner({ makers: [makerWrites(authSources.good)], checkers: [] }), { testRunnerFault: true });
}

/** The maker role returns something that is not a bridge result. */
export function malformedRoleResult(dir: string, clock: Clock): Promise<SideRun> {
  const garbage: Step = () => ({ note: 'I fixed it, trust me' });
  return sideRun(dir, 'blocked-malformed-role', clock, demoRunner({ makers: [garbage], checkers: [] }));
}
