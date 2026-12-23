import type { RunState } from './state.ts';

/**
 * What the owner's `maxSpendUsd` does when the run's spend cannot be measured (a runner that reports no usage, a call the proxy could not meter,
 * or a run log that cannot be read). Richard chose a cap that stops the run, so the default is to stop: a cap that silently never fires is worse
 * than no cap. Set this to `'warn'` to keep going with a note in the run log instead; nothing else needs to change.
 */
export const UNMEASURABLE_SPEND: 'stop' | 'warn' = 'stop';

export type SpendCheck =
  | { kind: 'ok'; spentUsd: number }
  | { kind: 'reached'; spentUsd: number }
  | { kind: 'unmeasured'; why: string; spentUsd: number };

/**
 * The run's recorded spend against the cap, derived from the run log every time (so a resumed run keeps its total). Spend is unmeasured when the
 * log cannot be read, when a role call returned without any `role.usage`, or when the proxy marked its own meter incomplete.
 */
export function checkSpend(st: RunState, cap: number): SpendCheck {
  const read = st.store.readRun(st.runId);
  if (!read.ok) return { kind: 'unmeasured', why: 'the run log could not be read', spentUsd: 0 };
  let spent = 0;
  const metered = new Set<string>();
  let incomplete = false;
  for (const e of read.value) {
    if (e.type === 'role.usage') {
      if (typeof e.data['estimatedUsd'] === 'number') spent += e.data['estimatedUsd'];
      metered.add(String(e.data['invocationId']));
      if (e.data['incomplete'] === true) incomplete = true;
    }
  }
  const unreported = read.value.filter((e) => e.type === 'role.result' && !metered.has(String(e.data['invocationId']))).length;
  if (unreported > 0) return { kind: 'unmeasured', why: `${unreported} role call(s) returned without a spend figure (a runner that reports no usage, or a call that failed)`, spentUsd: spent };
  if (incomplete) return { kind: 'unmeasured', why: 'the credential proxy could not meter a call that may have been billed', spentUsd: spent };
  return spent >= cap ? { kind: 'reached', spentUsd: spent } : { kind: 'ok', spentUsd: spent };
}
