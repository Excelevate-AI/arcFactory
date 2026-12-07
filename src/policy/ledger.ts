import path from 'node:path';
import type { Approval, RunEvent } from '../domain/types.ts';
import { canonicalJson } from '../domain/digest.ts';

/**
 * Checks one approval event against its recorded signature. Supplied by whoever owns the key (the store); policy never sees it.
 * `signed` is what the MAC must cover: the WHOLE event payload (`approvalSignedPayload`), not just the approval object, so the
 * waiting id the event settles (`data.id`), `approvalId`, action, target and candidateHead cannot be edited or copied onto another item.
 */
export type SignatureCheck = (approval: Approval, mac: unknown, signed?: unknown) => boolean;

/**
 * The value an `approval.granted` event's MAC covers (N11): every field of `data` except the MAC itself, under a format tag.
 * Signers call it on the data they are about to append; the ledger calls it on the data it reads back. A field added to or
 * changed in the event after signing therefore invalidates it. Old-format MACs (over the approval object alone) are not
 * accepted: the key store only accepts the versioned format.
 */
export function approvalSignedPayload(data: Record<string, unknown>): unknown {
  const { approvalMac: _mac, ...rest } = data;
  return { format: 'arcfactory.approval.event/2', data: rest };
}

export interface ForgedApproval {
  seq: number;
  runId: string;
  sliceId?: string;
  /** The waiting-item id or approval id the event claimed to settle. */
  claims: string;
  reason: 'bad_signature';
}

export interface ApprovalLedger {
  /** Approvals recorded by a human command whose signature verifies (or all well-formed ones when no check was given). */
  approvals: Approval[];
  /** `approval.granted` events that carry, or point to, an approval that is unsigned, mis-signed or not well formed. They count as absent. */
  forged: ForgedApproval[];
  /** Whether this `approval.granted` event may settle a waiting item. */
  settles(e: RunEvent): boolean;
  /**
   * Whether `approval` is exactly one the ledger believed (same content as an entry of `approvals`). Hand this to the controller
   * (`ControllerDeps.isAuthentic`) so `verifyApproval` rejects anything else with `bad_signature` inside the policy seam.
   */
  isAuthentic(approval: Approval): boolean;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';

function wellFormed(a: Partial<Approval> | undefined): a is Approval {
  return !!a && isStr(a.id) && isStr(a.approver) && isStr(a.action) && isStr(a.target) && isStr(a.scope) && isStr(a.runId) && isStr(a.grantedAt) && isStr(a.expiresAt);
}

/**
 * Reads the human approvals out of the private run log. The log is append-only but not secret from a maker (ADR-001, D2), so an
 * `approval.granted` is only believed when its `approvalMac` verifies. An unsigned or invalid one is reported in `forged` and
 * never returned in `approvals`; callers must use `approvals`, never raw event data. Without `check` nothing is verified
 * (library callers that already trust their events, tests); the CLI always passes one.
 */
export function readApprovalLedger(events: readonly RunEvent[], check?: SignatureCheck): ApprovalLedger {
  const approvals: Approval[] = [];
  const forged: ForgedApproval[] = [];
  const authenticIds = new Set<string>();
  const verdict = new Map<number, boolean>();
  const note = (e: RunEvent, claims: string): void => {
    forged.push({ seq: e.seq, runId: e.runId, ...(e.sliceId ? { sliceId: e.sliceId } : {}), claims, reason: 'bad_signature' });
  };

  for (const e of events) {
    if (e.type !== 'approval.granted') continue;
    const a = e.data['approval'] as Partial<Approval> | undefined;
    if (a === undefined || a === null) continue;
    if (!wellFormed(a)) { verdict.set(e.seq, false); note(e, String(e.data['id'] ?? 'unknown')); continue; }
    if (check && !check(a, e.data['approvalMac'], approvalSignedPayload(e.data))) { verdict.set(e.seq, false); note(e, a.id); continue; }
    verdict.set(e.seq, true);
    approvals.push(a);
    authenticIds.add(a.id);
    for (const k of ['id', 'approvalId']) { const v = e.data[k]; if (isStr(v)) authenticIds.add(v); }
  }
  // A bare record ("approval X was used") settles only what a verified approval backs.
  for (const e of events) {
    if (e.type !== 'approval.granted' || e.data['approval'] !== undefined) continue;
    const ref = e.data['approvalId'];
    if (check && isStr(ref) && !authenticIds.has(ref)) note(e, ref);
  }
  const believed = new Set(approvals.map((a) => canonicalJson(a)));
  return {
    approvals, forged,
    isAuthentic: (a) => believed.has(canonicalJson(a)),
    settles(e) {
      if (!check) return true;
      if (e.data['approval'] !== undefined) return verdict.get(e.seq) === true;
      const ref = e.data['approvalId'];
      return isStr(ref) && authenticIds.has(ref);
    },
  };
}

const str = (v: unknown): string | null => (isStr(v) ? v : null);
const within = (base: string, target: string): boolean => { const r = path.relative(path.resolve(base), path.resolve(target)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/**
 * Waiting items (approvals and decisions) nobody has answered yet. An item is answered by an approval.granted the ledger
 * believes, an approval.refused, any event with `data.resolves = id`, or, for an export_packet approval, a later
 * `packet.exported` for the same run, slice and candidate whose output directory is at or under the item's target.
 */
export function openWaiting(events: readonly RunEvent[], ledger: ApprovalLedger): RunEvent[] {
  const resolved = new Set<string>();
  for (const e of events) {
    if (e.type === 'approval.refused' || (e.type === 'approval.granted' && ledger.settles(e))) {
      for (const k of ['id', 'approvalId']) { const v = str(e.data[k]); if (v) resolved.add(v); }
    }
    const r = str(e.data['resolves']);
    if (r) resolved.add(r);
  }
  const exported = events.filter((e) => e.type === 'packet.exported');
  const satisfiedByExport = (w: RunEvent): boolean => {
    if (w.type !== 'approval.waiting' || w.data['action'] !== 'export_packet') return false;
    const target = str(w.data['target']);
    const head = str(w.data['candidateHead']);
    return target !== null && exported.some((x) => x.seq > w.seq && x.runId === w.runId && x.sliceId === w.sliceId
      && (head === null || x.data['head'] === head) && typeof x.data['directory'] === 'string' && within(target, x.data['directory']));
  };
  return events.filter((e) => (e.type === 'approval.waiting' || e.type === 'decision.queued') && str(e.data['id']) !== null
    && !resolved.has(e.data['id'] as string) && !satisfiedByExport(e));
}
