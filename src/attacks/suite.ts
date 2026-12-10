import { JUDGE_ATTACKS } from './judge-attacks.ts';
import type { Attack } from './types.ts';
import { HOST_ATTACKS } from './host-attacks.ts';
import { SIGNING_ATTACKS } from './signing-attacks.ts';

const byId = new Map<string, Attack>([...JUDGE_ATTACKS, ...HOST_ATTACKS, ...SIGNING_ATTACKS].map((a) => [a.id, a]));

/** Every shipped attack, in id order. */
export const ATTACKS: readonly Attack[] = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** The attacks named by `--only`: an id (any case) or a name. An unknown one is an error, never silently dropped. */
export function selectAttacks(only: readonly string[], all: readonly Attack[] = ATTACKS): { ok: true; attacks: Attack[] } | { ok: false; unknown: string[] } {
  if (only.length === 0) return { ok: true, attacks: [...all] };
  const unknown: string[] = [];
  const picked = new Set<Attack>();
  for (const want of only.flatMap((o) => o.split(',')).map((s) => s.trim()).filter(Boolean)) {
    const a = all.find((x) => x.id.toLowerCase() === want.toLowerCase() || x.name === want.toLowerCase());
    if (a) picked.add(a);
    else unknown.push(want);
  }
  return unknown.length > 0 ? { ok: false, unknown } : { ok: true, attacks: all.filter((a) => picked.has(a)) };
}
