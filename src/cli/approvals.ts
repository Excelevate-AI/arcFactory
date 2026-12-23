import type { Approval, ProjectMap, RunEvent } from '../domain/types.ts';
import { planApprovalState } from '../plan/index.ts';
import { approvalSignedPayload, forgedReasonText, readApprovalLedger, signatureCheckFor } from '../policy/index.ts';
import type { ApprovalLedger, SignatureCheck } from '../policy/index.ts';
import { readSchemeTimeline } from '../domain/signingScheme.ts';
import type { SchemeTimeline } from '../domain/signingScheme.ts';
import { approvalKeyFile, ed25519ApprovalSigner, inspectApprovalKey, loadEd25519Signer, openApprovalSigner, openApprovalVerifier, openEd25519Keys, openRunLogReadOnly } from '../store/index.ts';
import type { ApprovalSigner, RunStore, SealSettings } from '../store/index.ts';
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

/** The sealing settings for this run: the real host and environment, or what a test injected. Never reads `io.platform` (a test may fake that). */
export function sealSettings(io: Io): SealSettings {
  return { env: io.env, platform: io.sealing?.platform ?? process.platform, ...(io.sealing?.runner ? { runner: io.sealing.runner } : {}) };
}

/**
 * Which scheme NEW approvals use for this project, from the validly signed selections in its run log (default HMAC: nothing changes until
 * the owner runs `arcfactory keys select ed25519`). Read-only. A log that cannot be read is an error, never a quiet fallback to HMAC.
 */
export function signingTimeline(ctx: ProjectCtx): { ok: true; timeline: SchemeTimeline } | { ok: false; error: string } {
  const events = openRunLogReadOnly(ctx.stateDir).read();
  if (!events.ok) return { ok: false, error: events.errors.join('; ') };
  const keys = openEd25519Keys({ stateDir: ctx.stateDir });
  return { ok: true, timeline: readSchemeTimeline(events.value, (payload, mac) => keys.verify(payload, mac), { keyAvailable: (id) => keys.keyIds.includes(id) }) };
}

/**
 * The signer for this project's approvals. It never creates a key (N10): `arcfactory init` creates the HMAC key and `arcfactory keys init`
 * the Ed25519 key. With no key, or a key no creation record names (or one replaced since), it prints the NFR-08 failure with the repair and
 * returns null; nothing is recorded.
 *
 * The scheme is the one the owner selected (`arcfactory keys select`). Once Ed25519 is selected this never returns an HMAC signer: if the
 * Ed25519 key cannot be used it refuses instead of falling back (downgrade protection). Async because unsealing the key can run a system tool.
 */
export async function signerFor(io: Io, ctx: ProjectCtx, stage: string): Promise<KeyedSigner | null> {
  const refuse = (error: string, next: string): null => { reportFailure(io, { error, stage, workChanged: 'no', next }); return null; };
  const scheme = signingTimeline(ctx);
  // An unreadable log is reported below by the key inspection (as it always was); it never selects Ed25519 and never unlocks anything.
  if (scheme.ok && scheme.timeline.current === 'ed25519') {
    if (scheme.timeline.keyUnavailable) {
      const lost = scheme.timeline.selections.find((x) => x.keyUnavailable === true)!.keyId;
      return refuse(`this project selected Ed25519 and its key ${lost.slice(0, 16)} is no longer available here (its key files were removed or replaced): the selection cannot be verified, and arcFactory will not fall back to HMAC`,
        'Restore the Ed25519 key directory (the files "arcfactory keys status" names), or run "arcfactory clean" and approve again from the start. A new key from "arcfactory keys init" does not unblock this. Nothing was recorded.');
    }
    const loaded = await loadEd25519Signer({ stateDir: ctx.stateDir, seal: sealSettings(io) });
    if (!loaded.ok) {
      return refuse(`this project signs new approvals with Ed25519 and that key cannot be used: ${loaded.errors.join('; ')}`,
        'arcFactory will not fall back to HMAC. Run "arcfactory keys status" to see why; "arcfactory keys select hmac" returns to HMAC only with the Ed25519 key and a terminal. Nothing was recorded.');
    }
    const k = loaded.value;
    return {
      signer: ed25519ApprovalSigner(k.signer, openEd25519Keys({ stateDir: ctx.stateDir })), fingerprint: k.keyId.slice(0, 16), createdAt: k.createdAt,
      line: `Signing key: Ed25519 ${k.keyId.slice(0, 16)} (sealed: ${k.mode}), created by arcfactory keys init at ${k.createdAt}. This approval is signed with it, not with HMAC.`,
    };
  }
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
    const reported = new Set(events.filter((e) => e.type === 'approval.refused' && (e.data['reason'] === 'bad_signature' || e.data['reason'] === 'key_unrecorded' || e.data['reason'] === 'scheme_downgrade')).map((e) => e.data['forgedSeq']));
    for (const f of ledger.forged) {
      if (reported.has(f.seq)) continue;
      store.append({
        type: 'approval.refused', runId: f.runId, ...(f.sliceId ? { sliceId: f.sliceId } : {}),
        data: {
          id: `forged-${f.seq}`, reason: f.reason, forgedSeq: f.seq, claims: f.claims,
          note: f.reason === 'key_unrecorded' ? `an approval.granted event was ignored: ${ledger.keyProblem ?? 'the approval key has no creation record'}`
            : f.reason === 'scheme_downgrade' ? `an approval.granted event was ignored: ${forgedReasonText(f.reason)}` : 'an approval.granted event without a valid signature was ignored',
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

/**
 * The Ed25519 signer for an attestation (plan item 15), or why there is none. An attestation is only made when the owner selected Ed25519:
 * HMAC cannot be verified by anyone who does not hold the secret, so it never signs one. Never falls back, never prints key material.
 */
export async function attestationSigner(io: Io, ctx: ProjectCtx): Promise<{ signer: { keyId: string; signBytes(data: Uint8Array): string } } | { note: string }> {
  const scheme = signingTimeline(ctx);
  if (!scheme.ok || scheme.timeline.current !== 'ed25519') return { note: 'No attestation was written: this project signs with HMAC. Run "arcfactory keys select ed25519" to get a signed attestation.intoto.json beside the packet.' };
  if (scheme.timeline.keyUnavailable) return { note: 'No attestation was written: the Ed25519 key this project selected is not available here.' };
  const loaded = await loadEd25519Signer({ stateDir: ctx.stateDir, seal: sealSettings(io) });
  if (!loaded.ok) return { note: `No attestation was written: the Ed25519 key could not be used (${loaded.errors.join('; ')}).` };
  return { signer: loaded.value.signer };
}
