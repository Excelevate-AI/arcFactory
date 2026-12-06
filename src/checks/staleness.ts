import type { CheckDefinition, CheckReceipt, CheckState, Sha } from '../domain/types.ts';

/** AF-021: a receipt is fresh only for the exact head it observed. */
export function staleReceipts(receipts: readonly CheckReceipt[], currentHead: Sha): { fresh: CheckReceipt[]; stale: CheckReceipt[] } {
  const fresh: CheckReceipt[] = [];
  const stale: CheckReceipt[] = [];
  for (const r of receipts) (r.candidateHead === currentHead ? fresh : stale).push(r);
  return { fresh, stale };
}

/**
 * Per configured check: `planned` if never run, `stale` if only receipts for other heads exist,
 * otherwise the state of the latest receipt for this head (by startedAt; later array entry breaks ties).
 */
export function latestFreshState(
  receipts: readonly CheckReceipt[], defs: readonly CheckDefinition[], head: Sha,
): Record<string, CheckState> {
  const out: Record<string, CheckState> = {};
  for (const def of defs) {
    const mine = receipts.filter((r) => r.checkId === def.id);
    if (mine.length === 0) { out[def.id] = 'planned'; continue; }
    let latest: CheckReceipt | undefined;
    for (const r of mine) {
      if (r.candidateHead !== head) continue;
      if (!latest || Date.parse(r.startedAt) >= Date.parse(latest.startedAt)) latest = r;
    }
    out[def.id] = latest ? latest.state : 'stale';
  }
  return out;
}
