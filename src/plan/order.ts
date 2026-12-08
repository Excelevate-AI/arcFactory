import type { ProjectMap, Slice } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { findCycles } from './graph.ts';

/** Stable topological order: always take the earliest-declared slice whose dependencies are placed. */
export function orderSlices(map: Pick<ProjectMap, 'slices'>): Result<string[]> {
  const known = new Set(map.slices.map((s) => s.id));
  const errors: string[] = [];
  for (const s of map.slices) {
    for (const dep of s.dependsOn) if (!known.has(dep)) errors.push(`slice ${s.id} depends on unknown slice ${dep}`);
  }
  for (const c of findCycles(map.slices)) errors.push(`dependency cycle: ${c.join(' -> ')}`);
  if (errors.length > 0) return fail(...errors);

  const placed = new Set<string>();
  const order: string[] = [];
  while (order.length < map.slices.length) {
    const next = map.slices.find((s) => !placed.has(s.id) && s.dependsOn.every((d) => placed.has(d)));
    if (!next) return fail('dependency order could not be resolved');
    placed.add(next.id);
    order.push(next.id);
  }
  return ok(order);
}

/** Slices not yet done whose dependencies are all done, in plan order. */
export function readySlices(map: Pick<ProjectMap, 'slices'>, doneSliceIds: readonly string[]): Slice[] {
  const done = new Set(doneSliceIds);
  const ordered = orderSlices(map);
  const rank = new Map((ordered.ok ? ordered.value : map.slices.map((s) => s.id)).map((id, i) => [id, i] as const));
  return map.slices
    .filter((s) => !done.has(s.id) && s.dependsOn.every((d) => done.has(d)))
    .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
}
