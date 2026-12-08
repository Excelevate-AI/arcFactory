import type { AcceptanceItem, Slice } from '../domain/types.ts';

/** Check ids the slice depends on: its own plus those that observe its acceptance items. */
export function relevantCheckIds(slice: Slice, acceptance: readonly AcceptanceItem[]): string[] {
  const ids = new Set(slice.checkIds);
  for (const a of acceptance) if (slice.acceptanceIds.includes(a.id)) for (const c of a.checkIds) ids.add(c);
  return [...ids];
}
