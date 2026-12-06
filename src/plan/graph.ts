import type { Slice } from '../domain/types.ts';

/**
 * Finds dependency cycles by depth-first search in declaration order.
 * Each back edge yields one cycle, returned as ids with the first id repeated at the end.
 * Dependencies on unknown slices are ignored (reported elsewhere).
 */
export function findCycles(slices: readonly Pick<Slice, 'id' | 'dependsOn'>[]): string[][] {
  const byId = new Map(slices.map((s) => [s.id, s] as const));
  const state = new Map<string, 'active' | 'done'>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (id: string): void => {
    state.set(id, 'active');
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const st = state.get(dep);
      if (st === 'active') cycles.push([...stack.slice(stack.indexOf(dep)), dep]);
      else if (st === undefined) visit(dep);
    }
    stack.pop();
    state.set(id, 'done');
  };
  for (const s of slices) if (!state.has(s.id)) visit(s.id);
  return cycles;
}
