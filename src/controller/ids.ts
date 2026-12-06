import { randomUUID } from 'node:crypto';
import type { IdSource } from './types.ts';

/** Deterministic ids for tests and demos: `<prefix>-<kind>-<n>`, counted per kind. */
export function makeIdSource(prefix = 'id'): IdSource {
  const counts = new Map<string, number>();
  return {
    next(kind) {
      const n = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, n);
      return `${prefix}-${kind}-${n}`;
    },
  };
}

export const randomIdSource: IdSource = { next: (kind) => `${kind}-${randomUUID()}` };
