import type { Iso, RunEvent } from './types.ts';

/** The one reason text every consumer (ledger, status, doctor, init) uses when the key on disk is not one arcFactory recorded. */
export const KEY_UNTRUSTED_REASON = 'the approval key was not created by arcfactory init, or was replaced';
const FINGERPRINT = /^[0-9a-f]{16}$/;

/**
 * Whether the approval key on disk is the one `arcfactory init` recorded (N10).
 *   none        no key exists, so nothing can have been signed.
 *   recorded    the key's fingerprint equals a `key.created` record; approvals signed with it may be honoured.
 *   unrecorded  a key exists and the log holds no creation record at all: another process may have made it first.
 *   replaced    creation records exist, none for this key's fingerprint: the key was swapped after init.
 *
 * This detects pre-creation by a process that cannot write the run log; a same-user maker that can forge both the key and the
 * record is not stopped by it (docs/GATE4-PLAN.md WP4 to WP6).
 */
export type KeyTrust =
  | { state: 'none' }
  | { state: 'recorded'; fingerprint: string; createdAt: Iso }
  | { state: 'unrecorded'; fingerprint: string; reason: string }
  | { state: 'replaced'; fingerprint: string; recorded: string[]; reason: string };

interface Record_ { fingerprint: string; createdAt: Iso }

function creationRecords(events: readonly RunEvent[]): Record_[] {
  const out: Record_[] = [];
  for (const e of events) {
    if (e.type !== 'key.created') continue;
    const fp = e.data['fingerprint'];
    if (typeof fp !== 'string' || !FINGERPRINT.test(fp) || e.data['createdBy'] !== 'arcfactory') continue;
    const at = e.data['createdAt'];
    out.push({ fingerprint: fp, createdAt: typeof at === 'string' && at !== '' ? at : e.ts });
  }
  return out;
}

/** `fingerprint` is the fingerprint of the key currently on disk, or null when there is none. */
export function approvalKeyTrust(events: readonly RunEvent[], fingerprint: string | null): KeyTrust {
  if (fingerprint === null) return { state: 'none' };
  const records = creationRecords(events);
  const match = [...records].reverse().find((r) => r.fingerprint === fingerprint);
  if (match) return { state: 'recorded', fingerprint, createdAt: match.createdAt };
  if (records.length === 0) return { state: 'unrecorded', fingerprint, reason: `${KEY_UNTRUSTED_REASON} (key ${fingerprint} has no creation record)` };
  const recorded = [...new Set(records.map((r) => r.fingerprint))];
  return { state: 'replaced', fingerprint, recorded, reason: `${KEY_UNTRUSTED_REASON} (key ${fingerprint}; arcfactory init recorded ${recorded.join(', ')})` };
}
