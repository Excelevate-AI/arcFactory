import { randomUUID } from 'node:crypto';
import type { Io } from './io.ts';

export function newId(io: Io, kind: string): string {
  return io.ids ? io.ids.next(kind) : `${kind}-${randomUUID()}`;
}
