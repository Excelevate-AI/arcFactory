import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readMap } from '../plan/index.ts';
import { POLICY_FILE } from '../project/index.ts';
import { inspectApprovalKey, openRunLogReadOnly } from '../store/index.ts';
import type { FloorInputs } from '../floor/model.ts';
import { signatureCheck, verifiedApprovals } from './approvals.ts';
import { boundaryEvidenceFor } from './boundary.ts';
import type { Io } from './io.ts';
import { requirementsEvidenceFor } from './requirementsGate.ts';
import { judgeSuitesFor } from './judgeGate.ts';
import { EVENT_LOG } from './project.ts';
import type { ProjectCtx } from './project.ts';

const MAP_FILE = join('docs', 'arcfactory', 'map.json');

/**
 * Everything the factory floor shows, read the way `arcfactory status` reads it: the recipe, the map, the private run log (read-only: nothing
 * is created, repaired or locked), the signature check, the boundary evidence for this runner, the approval key's state and whether a run
 * holds the writer lock. The floor model is a pure function of what this returns.
 */
export async function floorInputsFor(io: Io, ctx: ProjectCtx): Promise<FloorInputs> {
  const reader = openRunLogReadOnly(ctx.stateDir);
  const events = reader.read();
  if (!events.ok) throw new Error(`the run log cannot be read: ${events.errors.join('; ')}`);
  const mapResult = await readMap(ctx.repoRoot);
  const mapExists = fileTime(join(ctx.repoRoot, MAP_FILE)) !== null;
  const key = inspectApprovalKey({ stateDir: ctx.stateDir });
  const judgeSuites = judgeSuitesFor(ctx, verifiedApprovals(ctx, events.value, null));
  return {
    policy: ctx.policy, map: mapResult.ok ? mapResult.value : null, events: events.value, now: io.clock.now().toISOString(),
    signatureCheck: signatureCheck(ctx), boundary: boundaryEvidenceFor(io, ctx, events.value),
    approvalKey: key.ok ? key.value : { state: 'unreadable', reason: key.errors.join('; ') },
    runActive: reader.inspectWriterLock().state === 'held',
    ...(mapResult.ok && mapResult.value.requirements ? { requirements: requirementsEvidenceFor(ctx, mapResult.value, verifiedApprovals(ctx, events.value, null)) } : {}),
    ...(judgeSuites ? { judgeSuites } : {}),
    ...(!mapResult.ok && mapExists ? { mapProblem: mapResult.errors.join('; ') } : {}),
  };
}

function fileTime(path: string): string | null {
  try { const s = statSync(path); return `${s.size}:${s.mtimeMs}`; } catch { return null; }
}

/** A stat of the files the page depends on, not a read: it changes when the run log, the map or the recipe does. */
export function floorVersionFor(ctx: ProjectCtx): string {
  return [join(ctx.stateDir, EVENT_LOG), join(ctx.repoRoot, MAP_FILE), join(ctx.repoRoot, POLICY_FILE)].map((p) => fileTime(p) ?? 'absent').join('|');
}
