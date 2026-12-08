// The demo's plan approval. The Product map in the fictional repo names `demo-owner` as its approver; since N12 that block is display
// only, so the demo harness plays the fictional owner the way it already does for gates and exports: it signs the plan.approved
// record with the demo's own approval key and appends it to the demo run log. What reads it back is the real ledger with a real
// signature check, so the demo exercises the same gate a person's `arcfactory plan approve` feeds. SIMULATED: the approver is fictional.
import { join } from 'node:path';
import type { Clock, ProjectMap } from '../domain/types.ts';
import { approvalRecordFor } from '../plan/index.ts';
import { planApprovalPayload, readApprovalLedger, signatureCheckFor } from '../policy/index.ts';
import type { PlanApprovalRecord, SignatureCheck } from '../policy/index.ts';
import { initApprovalKey, openApprovalSigner, openApprovalVerifier, openRunStore } from '../store/index.ts';
import { runnerDigest } from '../boundary/digest.ts';
import { gatherBoundary } from '../boundary/enforce.ts';
import type { BoundaryEvidence } from '../boundary/enforce.ts';
import { PROBE_IDS } from '../boundary/probes.ts';
import { buildReceipt, receiptEvent, SIMULATED_RECEIPT_NOTE } from '../boundary/receipt.ts';
import type { ApprovalSigner } from '../store/index.ts';

/** The demo's key lives beside its state dir, never inside it (the same layout the CLI uses). */
export const demoKeysDir = (demoRoot: string): string => join(demoRoot, 'keys');

/**
 * The demo's stand-in for the owner running `arcfactory init`: the same explicit key step (create the key, record its fingerprint in the
 * demo log), and the only place the demo creates a key. Idempotent. Returns the signer and the ledger check that also demands the record.
 * SIMULATED: the "owner" is the demo harness.
 */
export function initDemoKey(stateDir: string, keysDir: string, clock: Clock): { signer: ApprovalSigner; check: SignatureCheck } {
  const made = initApprovalKey({ stateDir, keysDir, clock });
  if (!made.ok) throw new Error(made.errors.join('; '));
  if (made.value.kind === 'refused') throw new Error(`the demo approval key was not created: ${made.value.reason}`);
  const signer = openApprovalSigner({ stateDir, keysDir });
  if (!signer.ok) throw new Error(signer.errors.join('; '));
  return { signer: signer.value, check: signatureCheckFor(signer.value) };
}

/**
 * Appends the signed plan approval of `map` (as the fictional approver its block names) to the demo log at `stateDir`, then reads
 * it back through the ledger with a real signature check. Returns the records the controller may rely on.
 */
export function approveDemoPlan(map: ProjectMap, stateDir: string, keysDir: string, clock: Clock): PlanApprovalRecord[] {
  const block = map.approval;
  if (block === null) throw new Error('the demo map carries no approval block to stand in for the fictional approver');
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const { signer, check } = initDemoKey(stateDir, keysDir, clock);
  const record = approvalRecordFor(map, block);
  opened.value.append({ type: 'plan.approved', runId: `plan-r${map.revision}`, data: { ...record, approvalMac: signer.sign(planApprovalPayload(record)) } });
  const events = opened.value.read();
  if (!events.ok) throw new Error(events.errors.join('; '));
  const records = readApprovalLedger(events.value, check).planApprovals;
  if (records.length === 0) throw new Error('the demo plan approval did not verify through the ledger');
  return records;
}

/**
 * The demo's stand-in for the owner having run `arcfactory boundary-check` on the scripted runner (WP5): autonomous mode needs a current
 * passing receipt, so the harness appends one, signed with the demo key by the real `receiptEvent`, and reads it back through the real
 * `gatherBoundary`. SIMULATED twice over: the runner is the bridge's scripted test double, and its "measurement" is the harness saying so;
 * the receipt's own note says it measured a simulated test double, and nothing here is evidence that any real runner contains a maker.
 */
export function measureDemoRunner(projectId: string, stateDir: string, keysDir: string, clock: Clock): BoundaryEvidence {
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const { signer } = initDemoKey(stateDir, keysDir, clock);
  const digest = runnerDigest(undefined, process.platform);
  opened.value.append(receiptEvent(signer, buildReceipt({
    projectId, runnerDigest: digest, probes: PROBE_IDS.map((id) => ({ id, verdict: 'contained' as const })), checkedAt: clock.now(),
    platform: process.platform, nodeVersion: process.version, noteSuffix: SIMULATED_RECEIPT_NOTE,
  })));
  const events = opened.value.read();
  const verify = openApprovalVerifier({ stateDir, keysDir });
  if (!events.ok || !verify.ok) throw new Error('the demo boundary receipt could not be read back');
  const evidence = gatherBoundary({ events: events.value, projectId, runnerDigest: digest, now: clock.now(), verify: verify.value, runnerInjected: true });
  if (!evidence.verified) throw new Error(`the demo boundary receipt did not verify: ${evidence.reason}`);
  return evidence;
}
