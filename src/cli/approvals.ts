import type { Approval, ProjectMap, RunEvent } from '../domain/types.ts';
import { planApprovalState } from '../plan/index.ts';
import { approvalSignedPayload, readApprovalLedger, signatureCheckFor } from '../policy/index.ts';
import type { ApprovalLedger, SignatureCheck } from '../policy/index.ts';
import { approvalKeyFile, inspectApprovalKey, openApprovalSigner, openApprovalVerifier } from '../store/index.ts';
import type { ApprovalSigner, RunStore } from '../store/index.ts';
import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import type { ProjectCtx } from './project.ts';

/** A signer for a key `arcfactory init` recorded, with what the owner sees at confirmation so a surprise key is noticeable (N10). */
export interface KeyedSigner {
  signer: ApprovalSigner;
  fingerprint: string;
  createdAt: string;
  /** One line for the confirmation text: the key's fingerprint and when arcFactory created it. Never the key. */
  line: string;
}

/**
 * The signer for this project's approvals. It never creates the key (N10): `arcfactory init` is the only creator. With no key, or a key
 * no creation record names (or one replaced since), it prints the NFR-08 failure with the repair and returns null; nothing is recorded.
 */
export function signerFor(io: Io, ctx: ProjectCtx, stage: string): KeyedSigner | null {
  const refuse = (error: string, next: string): null => { reportFailure(io, { error, stage, workChanged: 'no', next }); return null; };
  const trust = inspectApprovalKey({ stateDir: ctx.stateDir });
  if (!trust.ok) return refuse(trust.errors.join('; '), 'Fix or move aside the approval key named above (or run "arcfactory init --rotate-key"), then run the command again; nothing was recorded.');
  const t = trust.value;
  if (t.state === 'none') {
    return refuse(`this project has no approval key (${approvalKeyFile({ stateDir: ctx.stateDir })})`, 'Run "arcfactory init" once to create and record the approval key, then run the command again; nothing was recorded.');
  }
  if (t.state !== 'recorded') {
    return refuse(t.reason, 'Run "arcfactory init --rotate-key" to move that key aside (renamed, never deleted) and start a recorded one; approvals signed by the old key will then read as unverifiable. Nothing was recorded.');
  }
  const s = openApprovalSigner({ stateDir: ctx.stateDir });
  if (!s.ok) return refuse(s.errors.join('; '), 'Fix or move aside the approval key named above, then run the command again; nothing was recorded.');
  return { signer: s.value, fingerprint: t.fingerprint, createdAt: t.createdAt, line: `Approval key: ${t.fingerprint}, created by arcfactory init at ${t.createdAt}.` };
}

/** Signature check for reading approvals back: never creates a key. A key that cannot be read verifies nothing (fail closed). Carries the key fingerprint, so the ledger also demands its creation record. */
export function signatureCheck(ctx: ProjectCtx): SignatureCheck {
  const v = openApprovalVerifier({ stateDir: ctx.stateDir });
  // With no `signed` payload the check fails closed: an approval alone is no longer what the MAC covers (N11).
  if (v.ok) return signatureCheckFor(v.value);
  const closed: SignatureCheck = () => false;
  closed.keyFingerprint = null;
  return closed;
}

/**
 * The approvals a consumer may act on: only those with a valid signature. Unsigned, mis-signed or malformed ones are treated as
 * absent and reported once each as an `approval.refused` event with reason `bad_signature` (its id is `forged-<seq>`, never
 * the id of a waiting item, so a forger cannot use the report to settle anything). `store` may be null for a read-only caller.
 */
export function verifiedApprovals(ctx: ProjectCtx, events: readonly RunEvent[], store: RunStore | null): ApprovalLedger {
  const ledger = readApprovalLedger(events, signatureCheck(ctx));
  if (store) {
    const reported = new Set(events.filter((e) => e.type === 'approval.refused' && (e.data['reason'] === 'bad_signature' || e.data['reason'] === 'key_unrecorded')).map((e) => e.data['forgedSeq']));
    for (const f of ledger.forged) {
      if (reported.has(f.seq)) continue;
      store.append({
        type: 'approval.refused', runId: f.runId, ...(f.sliceId ? { sliceId: f.sliceId } : {}),
        data: {
          id: `forged-${f.seq}`, reason: f.reason, forgedSeq: f.seq, claims: f.claims,
          note: f.reason === 'key_unrecorded' ? `an approval.granted event was ignored: ${ledger.keyProblem ?? 'the approval key has no creation record'}` : 'an approval.granted event without a valid signature was ignored',
        },
      });
    }
  }
  return ledger;
}

/** The event data of an `approval.granted` with its MAC over the whole payload (id, approvalId, action, target, candidateHead and the approval). */
export function signedGrant(signer: ApprovalSigner, data: Record<string, unknown>): Record<string, unknown> {
  return { ...data, approvalMac: signer.sign(approvalSignedPayload(data)) };
}

/**
 * N12. The repair for a map that is not approved by a signed record: the one command that writes it.
 * Names the approver the file claims when it carries a block (the likely owner), else the first slice owner.
 */
export function planApproveRepair(map: ProjectMap): string {
  const who = map.approval?.approver ?? map.slices[0]?.owner ?? '<Name>';
  return `Review the map, then run "arcfactory plan approve --as \"${who}\"" as that owner; map.json's own approval block approves nothing.`;
}

/**
 * Stops a launch (`run`, `resume`) on a Product map whose `approval` block is not backed by a signed record for exactly this
 * revision and content: hand-written, copied, left from an older arcFactory, or voided by an edit. Prints the NFR-08 failure
 * and returns true. A map without any block keeps the normal refusal from the controller (a blocked run, exit 2).
 */
export function refusedForUnsignedPlan(io: Io, map: ProjectMap, ledger: ApprovalLedger, stage: string): boolean {
  if (map.size !== 'product' || map.approval === null) return false;
  const state = planApprovalState(map, ledger.planApprovals);
  if (state.approved) return false;
  reportFailure(io, { error: `plan revision ${map.revision} is not approved: ${state.reason}`, stage, workChanged: 'no', next: planApproveRepair(map) });
  return true;
}
