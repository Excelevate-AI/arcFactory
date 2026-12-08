// The controller's use of the slice pack (src/pack): build the pack a role will read from the frozen scope and the run log, and refuse before any
// role starts when the binding sections cannot fit the budget.
import { buildPack, gatherInputs, PACK_BUDGET, preflightPack, requirementsSource } from '../pack/index.ts';
import type { Pack, PackRole } from '../pack/index.ts';
import type { Candidate } from '../domain/types.ts';
import { sliceNeighbourhood } from '../lens/pack.ts';
import type { FrozenScope } from './admission.ts';
import { join } from 'node:path';
import { emit } from './state.ts';
import type { RunState } from './state.ts';

export type PackBuild = { ok: true; pack: Pack } | { ok: false; reason: string };

export const budgetOf = (st: RunState): number => st.deps.policy.contextBudgetBytes ?? PACK_BUDGET.default;

interface PackArgs {
  attempt: number;
  /** The repair input of the attempt (`{previousAttempt, previousHead, findings, previousReceipts}`); present for a repair. */
  repair?: Record<string, unknown>;
  candidate?: Pick<Candidate, 'base' | 'head' | 'changedPaths'>;
}

/** Build the pack for one role invocation. Pure with respect to the run: it emits nothing (`callRole` records `pack.built` when the role is called). */
export function buildRolePack(st: RunState, role: PackRole, a: PackArgs, frozen: FrozenScope = st.frozen!): PackBuild {
  const { deps } = st;
  const events = st.store.read();
  // Advisory code context, only when `arcfactory lens build` has saved an index: the lens is optional and a pack without one is unchanged.
  const lens = sliceNeighbourhood(deps.repoRoot, join(deps.stateDir, 'lens', 'index.json'), frozen.slice.allowedPaths);
  const gathered = gatherInputs({
    map: deps.map, policy: deps.policy, events: events.ok ? events.value : [], sliceId: frozen.slice.id, role,
    ...(lens.state === 'ok' ? { neighbourhood: { source: lens.source, text: lens.text } } : {}),
    scope: { slice: frozen.slice, acceptance: frozen.acceptance, checks: frozen.checks, constraints: frozen.brief.constraints },
    requirements: requirementsSource(deps.requirements, deps.map, deps.repoRoot),
    run: { runId: st.runId, attempt: a.attempt },
    ...(role === 'checker' && a.candidate ? { candidate: { base: a.candidate.base, head: a.candidate.head, changedPaths: [...a.candidate.changedPaths] }, guard: { flagged: st.guard.flagged, paths: st.guard.paths, weakened: st.guard.weakened, reviewPaths: st.reviewPaths } } : {}),
    ...(role === 'repair' ? { repair: a.repair } : {}),
  });
  if (!gathered.ok) return { ok: false, reason: gathered.errors.join('; ') };
  const built = buildPack(gathered.value, { role, bytes: budgetOf(st) });
  return built.ok ? { ok: true, pack: built.value } : { ok: false, reason: built.errors.join('; ') };
}

/** `pack.built`: what a role was given, by size and id, never by text. */
export function recordPack(st: RunState, pack: Pack, attempt: number): void {
  emit(st, 'pack.built', {
    role: pack.role, sliceId: st.input.sliceId, attempt, budget: pack.budget, bytes: pack.bytes, digest: pack.digest,
    binding: pack.sections.filter((s) => s.class === 'binding').length,
    optionalIncluded: pack.sections.filter((s) => s.class === 'optional' && s.included).length,
    omitted: pack.omitted.map((o) => o.id),
  }, { attempt });
}

/** Before any workspace or role exists: the first attempt's briefs must fit the budget (see `pack/preflight.ts`). Null when they do, else the reason. */
export function preflightRun(st: RunState, frozen: FrozenScope): string | null {
  const { deps } = st;
  const events = st.store.read();
  return preflightPack({
    map: deps.map, policy: deps.policy, events: events.ok ? events.value : [], sliceId: frozen.slice.id, budget: budgetOf(st), base: frozen.base,
    scope: { slice: frozen.slice, acceptance: frozen.acceptance, checks: frozen.checks, constraints: frozen.brief.constraints },
    requirements: requirementsSource(deps.requirements, deps.map, deps.repoRoot),
  })?.reason ?? null;
}
