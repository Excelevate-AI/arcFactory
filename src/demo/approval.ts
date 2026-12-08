// The demo's plan approval. The Product map in the fictional repo names `demo-owner` as its approver; since N12 that block is display
// only, so the demo harness plays the fictional owner the way it already does for gates and exports: it signs the plan.approved
// record with the demo's own approval key and appends it to the demo run log. What reads it back is the real ledger with a real
// signature check, so the demo exercises the same gate a person's `arcfactory plan approve` feeds. SIMULATED: the approver is fictional.
import { join } from 'node:path';
import type { Approval, Clock, ProjectMap } from '../domain/types.ts';
import { approvalRecordFor } from '../plan/index.ts';
import { planApprovalPayload, readApprovalLedger } from '../policy/index.ts';
import type { PlanApprovalRecord } from '../policy/index.ts';
import { openApprovalSigner, openRunStore } from '../store/index.ts';

/** The demo's key lives beside its state dir, never inside it (the same layout the CLI uses). */
export const demoKeysDir = (demoRoot: string): string => join(demoRoot, 'keys');

/**
 * Appends the signed plan approval of `map` (as the fictional approver its block names) to the demo log at `stateDir`, then reads
 * it back through the ledger with a real signature check. Returns the records the controller may rely on.
 */
export function approveDemoPlan(map: ProjectMap, stateDir: string, keysDir: string, clock: Clock): PlanApprovalRecord[] {
  const block = map.approval;
  if (block === null) throw new Error('the demo map carries no approval block to stand in for the fictional approver');
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const signer = openApprovalSigner({ stateDir, keysDir });
  if (!signer.ok) throw new Error(signer.errors.join('; '));
  const record = approvalRecordFor(map, block);
  opened.value.append({ type: 'plan.approved', runId: `plan-r${map.revision}`, data: { ...record, approvalMac: signer.value.sign(planApprovalPayload(record)) } });
  const events = opened.value.read();
  if (!events.ok) throw new Error(events.errors.join('; '));
  const check = (_a: Approval, mac: unknown, signed?: unknown): boolean => signed !== undefined && signer.value.verify(signed, mac);
  const records = readApprovalLedger(events.value, check).planApprovals;
  if (records.length === 0) throw new Error('the demo plan approval did not verify through the ledger');
  return records;
}
