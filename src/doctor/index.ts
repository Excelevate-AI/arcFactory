import { loadPolicy } from '../project/index.ts';
import { systemClock } from '../domain/types.ts';
import { approvalKeyItem } from './approvalKey.ts';
import { boundaryItem } from './boundary.ts';
import { projectItems } from './project.ts';
import { requirementsItem } from './requirements.ts';
import { roomsItem } from './rooms.ts';
import { arcstackItem, claudeItem, gitItems, nodeItem, nodeOnPathItem, shItem } from './runtime.ts';
import { signingItem } from './signing.ts';
import { stateItem } from './state.ts';
import { defaultProbes } from './probes.ts';
import type { DoctorItem, DoctorOptions, DoctorReport } from './types.ts';

export type { DoctorItem, DoctorOptions, DoctorProbes, DoctorReport, DoctorStage, DoctorStatus } from './types.ts';

export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const probes = { ...defaultProbes, ...opts.probes };
  const policy = loadPolicy(opts.repoRoot);
  const items: DoctorItem[] = [];

  items.push(nodeItem(probes));
  items.push(...(await gitItems(probes, opts.repoRoot, env)));
  const claude = await claudeItem(probes, env);
  items.push(claude.item);
  items.push(await arcstackItem(probes, env, claude.found, policy.ok ? policy.value.arcstackVersion : null));
  items.push(nodeOnPathItem(env, platform, opts.repoRoot));

  items.push(policy.ok
    ? stateItem(opts.repoRoot, opts.stateDirResolver({ projectId: policy.value.projectId, repoRoot: opts.repoRoot }))
    : {
      id: 'state-dir', stage: 'state', status: 'warn',
      message: 'State directory not checked: it is project-scoped and the project recipe is not readable.',
    });

  if (policy.ok) {
    const key = approvalKeyItem(opts.stateDirResolver({ projectId: policy.value.projectId, repoRoot: opts.repoRoot }));
    if (key) items.push(key);
    const signing = signingItem(opts.stateDirResolver({ projectId: policy.value.projectId, repoRoot: opts.repoRoot }));
    if (signing) items.push(signing);
    const boundary = boundaryItem({
      policy: policy.value, repoRoot: opts.repoRoot, stateDir: opts.stateDirResolver({ projectId: policy.value.projectId, repoRoot: opts.repoRoot }),
      env, platform, clock: opts.clock ?? systemClock, runnerInjected: opts.runnerInjected === true,
    });
    if (boundary) items.push(boundary);
    const rooms = await roomsItem({ policy: policy.value, env, platform, probes });
    if (rooms) items.push(rooms);
  }

  if (platform === 'win32') items.push(await shItem(probes, env));
  items.push(...projectItems(opts.repoRoot, policy, { env, platform }));
  if (policy.ok) {
    const requirements = await requirementsItem({
      policy: policy.value, repoRoot: opts.repoRoot, stateDir: opts.stateDirResolver({ projectId: policy.value.projectId, repoRoot: opts.repoRoot }), clock: opts.clock ?? systemClock,
    });
    if (requirements) items.push(requirements);
  }

  const runtimeOk = !items.some((i) => i.status === 'blocked' && (i.stage === 'runtime' || i.stage === 'state'));
  const anyBlocked = items.some((i) => i.status === 'blocked');
  return {
    items,
    canPlan: runtimeOk && policy.ok,
    canInvokeArcstack: runtimeOk,
    canAdmitMaker: !anyBlocked && !items.some((i) => i.blocksMaker === true),
  };
}
