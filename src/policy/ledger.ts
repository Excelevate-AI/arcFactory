import path from 'node:path';
import type { Approval, RunEvent } from '../domain/types.ts';
import { canonicalJson } from '../domain/digest.ts';
import { approvalKeyTrust } from '../domain/keyTrust.ts';
import type { KeyTrust } from '../domain/keyTrust.ts';
import { formatEd25519Mac, readSchemeTimeline } from '../domain/signingScheme.ts';
import type { IgnoredSelection, MacInfo, SigningScheme } from '../domain/signingScheme.ts';

/**
 * Checks one approval event against its recorded signature. Supplied by whoever owns the key (the store); policy never sees it.
 * `signed` is what the MAC must cover: the WHOLE event payload (`approvalSignedPayload`), not just the approval object, so the
 * waiting id the event settles (`data.id`), `approvalId`, action, target and candidateHead cannot be edited or copied onto another item.
 *
 * `keyFingerprint` (N10) is the fingerprint of the key the check verifies with (null: no key). When it is present the ledger also
 * requires a `key.created` record for exactly that fingerprint before it believes ANY approval; a plain function carries no such requirement.
 */
export interface SignatureCheck {
  (approval: Approval, mac: unknown, signed?: unknown): boolean;
  keyFingerprint?: string | null;
  /**
   * Which scheme a MAC claims (HMAC or Ed25519) and whether an Ed25519 key id is trusted. When present the ledger judges each record by its own
   * scheme: the HMAC key's trust (`keyFingerprint`) applies to HMAC records only, an Ed25519 record with an unknown key id is refused, and an
   * HMAC record appended after the project selected Ed25519 is refused as a downgrade. Absent: every MAC is treated as HMAC, as before.
   */
  macInfo?: (mac: unknown) => MacInfo;
}

/** Why a record that claims to be signed is not believed. `scheme_downgrade`: HMAC-signed after the project selected Ed25519 (docs/SIGNING.md). */
export type ForgedReason = 'bad_signature' | 'key_unrecorded' | 'scheme_downgrade';

/** One line for status and the refusal record: what the reason means for the reader. */
export function forgedReasonText(reason: ForgedReason, keyProblem: string | null = null): string {
  if (reason === 'key_unrecorded') return keyProblem ?? 'the signing key is unknown or has no creation record';
  if (reason === 'scheme_downgrade') return 'signed with HMAC after this project selected Ed25519; "arcfactory keys select hmac" is the only way back';
  return 'not signed by this machine for the current format';
}

/** The check the CLI and the demo hand to the ledger: the key's MAC verification plus the key's fingerprint, so a key nobody recorded is refused. */
export function signatureCheckFor(verifier: { verify(value: unknown, mac: unknown): boolean; fingerprint: string | null; macInfo?(mac: unknown): MacInfo }): SignatureCheck {
  const check: SignatureCheck = (_approval, mac, signed) => signed !== undefined && verifier.verify(signed, mac);
  check.keyFingerprint = verifier.fingerprint;
  if (verifier.macInfo) check.macInfo = (mac) => verifier.macInfo!(mac);
  return check;
}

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

/**
 * A signed human approval of one exact plan (N12): which project, which revision, and the digest of the map content that was
 * approved. `plan approve` signs `planApprovalPayload(record)` and records `{ ...record, approvalMac }` as a `plan.approved` event.
 */
export interface PlanApprovalRecord {
  projectId: string;
  revision: number;
  approver: string;
  approvalId: string;
  at: string;
  /** `plan.mapContentDigest` of the map as approved (everything but its `approval` block). */
  mapDigest: string;
}

/** What a plan approval's MAC covers: every field of the record, under a format tag. A record without `mapDigest` cannot verify. */
export function planApprovalPayload(r: PlanApprovalRecord): unknown {
  return { format: 'arcfactory.plan.approval/2', projectId: r.projectId, revision: r.revision, approver: r.approver, approvalId: r.approvalId, at: r.at, mapDigest: r.mapDigest };
}

/**
 * A signed human approval of the exact CONTENT of the requirements (the ledger of what the software must do): which project, and the digest
 * of the validated requirements (`requirements.requirementsDigest`). Deliberately not bound to a plan revision: re-planning slices must not
 * force the owner to re-approve requirements whose text did not change. `requirements approve` records `{ ...record, approvalMac }` as a
 * `requirements.approved` event.
 */
export interface RequirementsApprovalRecord {
  projectId: string;
  approver: string;
  approvalId: string;
  at: string;
  requirementsDigest: string;
}

/** What a requirements approval's MAC covers: every field of the record, under a format tag different from the plan approval's. */
export function requirementsApprovalPayload(r: RequirementsApprovalRecord): unknown {
  return { format: 'arcfactory.requirements.approval/1', projectId: r.projectId, approver: r.approver, approvalId: r.approvalId, at: r.at, requirementsDigest: r.requirementsDigest };
}

/**
 * A signed human approval of the exact CONTENT of one hidden-test suite (src/judge): which project, which suite id, and the suite's content digest.
 * Not bound to a plan revision or a candidate (a suite outlives both), but to the digest alone: a changed test, label or regression mark is a different
 * suite and is not approved. `judge approve` records `{ ...record, approvalMac }` as a `judge.suite.approved` event. It is the same signing key and the
 * same ledger as every other approval; only the signed record differs.
 */
export interface JudgeSuiteApprovalRecord {
  projectId: string;
  suiteId: string;
  suiteDigest: string;
  approver: string;
  approvalId: string;
  at: string;
}

/** What a suite approval's MAC covers: every field of the record, under a format tag different from every other approval's. */
export function judgeSuiteApprovalPayload(r: JudgeSuiteApprovalRecord): unknown {
  return { format: 'arcfactory.judge.suite.approval/1', projectId: r.projectId, suiteId: r.suiteId, suiteDigest: r.suiteDigest, approver: r.approver, approvalId: r.approvalId, at: r.at };
}

export interface ForgedApproval {
  seq: number;
  runId: string;
  sliceId?: string;
  /** The waiting-item id or approval id the event claimed to settle. */
  claims: string;
  /** `bad_signature`: the MAC does not verify. `key_unrecorded`: the key itself is not one arcFactory recorded (N10), or an Ed25519 key id is unknown. `scheme_downgrade`: see `ForgedReason`. */
  reason: ForgedReason;
}

export interface ApprovalLedger {
  /** Approvals recorded by a human command whose signature verifies (or all well-formed ones when no check was given). */
  approvals: Approval[];
  /** `approval.granted` events that carry, or point to, an approval that is unsigned, mis-signed or not well formed. They count as absent. */
  forged: ForgedApproval[];
  /** Plan approvals (`plan.approved` events) whose signature verifies, or all complete ones when no check was given. */
  planApprovals: PlanApprovalRecord[];
  /** `plan.approved` events that are unsigned, mis-signed or in the old format without a map digest. They count as absent. */
  forgedPlans: Array<{ seq: number; claims: string; reason: ForgedReason }>;
  /** Requirements approvals (`requirements.approved` events) whose signature verifies, with the event number that records each (for citations). */
  requirementsApprovals: Array<RequirementsApprovalRecord & { seq: number }>;
  /** `requirements.approved` events that are unsigned, mis-signed, incomplete or under an unrecorded key. They count as absent. */
  forgedRequirements: Array<{ seq: number; claims: string; reason: ForgedReason }>;
  /** Hidden-suite approvals (`judge.suite.approved` events) whose signature verifies, with the event number that records each. */
  judgeSuiteApprovals: Array<JudgeSuiteApprovalRecord & { seq: number }>;
  /** `judge.suite.approved` events that are unsigned, mis-signed, incomplete or under an unrecorded key. They count as absent. */
  forgedJudgeSuites: Array<{ seq: number; claims: string; reason: ForgedReason }>;
  /** Which scheme NEW approvals use according to the log (`hmac` unless the owner selected Ed25519 with a valid signed selection). */
  signingScheme: SigningScheme;
  /** Ed25519 was selected and its key is no longer available here: signing refuses, and an HMAC record after the selection is still a downgrade. */
  signingKeyUnavailable: boolean;
  /** `signing.scheme.selected` events that were ignored (unsigned, mis-signed, replayed), with why. */
  ignoredSchemeSelections: IgnoredSelection[];
  /** Whether the key on disk is one `arcfactory init` recorded; null when the check did not say which key it uses. */
  keyTrust: KeyTrust | null;
  /** Why no approval is believed although the key may verify them (a key with no, or a different, creation record); null when there is none. */
  keyProblem: string | null;
  /** Whether this `approval.granted` event may settle a waiting item. */
  settles(e: RunEvent): boolean;
  /**
   * Whether `approval` is exactly one the ledger believed (same content as an entry of `approvals`). Hand this to the controller
   * (`ControllerDeps.isAuthentic`) so `verifyApproval` rejects anything else with `bad_signature` inside the policy seam.
   */
  isAuthentic(approval: Approval): boolean;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';

function planRecordOf(d: Record<string, unknown>): PlanApprovalRecord | null {
  const { projectId, revision, approver, approvalId, at, mapDigest } = d;
  if (!isStr(projectId) || !Number.isInteger(revision) || !isStr(approver) || !isStr(approvalId) || !isStr(at) || !isStr(mapDigest)) return null;
  return { projectId, revision: revision as number, approver, approvalId, at, mapDigest };
}

function requirementsRecordOf(d: Record<string, unknown>): RequirementsApprovalRecord | null {
  const { projectId, approver, approvalId, at, requirementsDigest } = d;
  if (!isStr(projectId) || !isStr(approver) || !isStr(approvalId) || !isStr(at) || !isStr(requirementsDigest)) return null;
  return { projectId, approver, approvalId, at, requirementsDigest };
}

function judgeSuiteRecordOf(d: Record<string, unknown>): JudgeSuiteApprovalRecord | null {
  const { projectId, suiteId, suiteDigest, approver, approvalId, at } = d;
  if (!isStr(projectId) || !isStr(suiteId) || !isStr(suiteDigest) || !isStr(approver) || !isStr(approvalId) || !isStr(at)) return null;
  return { projectId, suiteId, suiteDigest, approver, approvalId, at };
}

function judgeSuiteAsApproval(r: JudgeSuiteApprovalRecord, runId: string): Approval {
  return { id: r.approvalId, approver: r.approver, action: 'approve_judge_suite', target: `${r.projectId}/${r.suiteId}`, scope: 'judge-suite', runId, grantedAt: r.at, expiresAt: r.at };
}

function requirementsAsApproval(r: RequirementsApprovalRecord, runId: string): Approval {
  return { id: r.approvalId, approver: r.approver, action: 'approve_requirements', target: r.projectId, scope: 'requirements', runId, grantedAt: r.at, expiresAt: r.at };
}

/** The check function is typed over `Approval`; a plan approval is shown to it in that shape (it verifies the MAC over the payload, not this). */
function planAsApproval(r: PlanApprovalRecord, runId: string): Approval {
  return { id: r.approvalId, approver: r.approver, action: 'approve_plan', target: r.projectId, scope: `plan:r${r.revision}`, runId, grantedAt: r.at, expiresAt: r.at };
}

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
  const note = (e: RunEvent, claims: string, reason: ForgedApproval['reason'] = 'bad_signature'): void => {
    forged.push({ seq: e.seq, runId: e.runId, ...(e.sliceId ? { sliceId: e.sliceId } : {}), claims, reason });
  };
  // N10: with a keyed check, a key that has no creation record (or a different one) makes every approval unverifiable.
  const keyTrust = check && check.keyFingerprint !== undefined ? approvalKeyTrust(events, check.keyFingerprint) : null;
  const keyProblem = keyTrust !== null && (keyTrust.state === 'unrecorded' || keyTrust.state === 'replaced') ? keyTrust.reason : null;
  // Which scheme new approvals use, from the validly signed selections in the log; the default is HMAC. Without a check nothing is verified.
  const selectionStub: Approval = { id: 'signing-scheme', approver: 'owner', action: 'select_signing_scheme', target: 'project', scope: 'signing', runId: 'project-key', grantedAt: '1970-01-01T00:00:00.000Z', expiresAt: '1970-01-01T00:00:00.000Z' };
  const probeSig = `${'A'.repeat(86)}==`;
  const info = check?.macInfo;
  const timeline = check
    ? readSchemeTimeline(events, (payload, mac) => check(selectionStub, mac, payload), info ? { keyAvailable: (id) => info(formatEd25519Mac(id, probeSig)).keyKnown === true } : {})
    : null;
  /**
   * Why a record is refused before its signature is even checked, or null. Each record is judged by its own scheme: an Ed25519 record needs a
   * trusted key id (the HMAC key's trust is irrelevant to it); an HMAC record needs a trusted HMAC key and must not postdate an Ed25519 selection.
   */
  const refusal = (e: RunEvent, mac: unknown): ForgedReason | null => {
    if (!check) return null;
    const info = check.macInfo?.(mac);
    if (info?.scheme === 'ed25519') return info.keyKnown === false ? 'key_unrecorded' : null;
    if (keyProblem !== null) return 'key_unrecorded';
    if (info?.scheme === 'hmac' && timeline !== null && timeline.schemeAt(e.seq) === 'ed25519') return 'scheme_downgrade';
    return null;
  };

  for (const e of events) {
    if (e.type !== 'approval.granted') continue;
    const a = e.data['approval'] as Partial<Approval> | undefined;
    if (a === undefined || a === null) continue;
    if (!wellFormed(a)) { verdict.set(e.seq, false); note(e, String(e.data['id'] ?? 'unknown')); continue; }
    const why = refusal(e, e.data['approvalMac']);
    if (why !== null) { verdict.set(e.seq, false); note(e, a.id, why); continue; }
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
  const planApprovals: PlanApprovalRecord[] = [];
  const forgedPlans: ApprovalLedger['forgedPlans'] = [];
  for (const e of events) {
    if (e.type !== 'plan.approved') continue;
    const d = e.data;
    const record = planRecordOf(d);
    const claims = String(d['approvalId'] ?? 'unknown');
    // The record must be complete (an old-format one has no digest) and, when a check is supplied, its MAC must cover all of it.
    if (record === null) { if (check) forgedPlans.push({ seq: e.seq, claims, reason: 'bad_signature' }); continue; }
    const why = refusal(e, d['approvalMac']);
    if (why !== null) { forgedPlans.push({ seq: e.seq, claims, reason: why }); continue; }
    if (check && !check(planAsApproval(record, e.runId), d['approvalMac'], planApprovalPayload(record))) { forgedPlans.push({ seq: e.seq, claims, reason: 'bad_signature' }); continue; }
    planApprovals.push(record);
  }
  const requirementsApprovals: ApprovalLedger['requirementsApprovals'] = [];
  const forgedRequirements: ApprovalLedger['forgedRequirements'] = [];
  for (const e of events) {
    if (e.type !== 'requirements.approved') continue;
    const d = e.data;
    const record = requirementsRecordOf(d);
    const claims = String(d['approvalId'] ?? 'unknown');
    if (record === null) { if (check) forgedRequirements.push({ seq: e.seq, claims, reason: 'bad_signature' }); continue; }
    const why = refusal(e, d['approvalMac']);
    if (why !== null) { forgedRequirements.push({ seq: e.seq, claims, reason: why }); continue; }
    if (check && !check(requirementsAsApproval(record, e.runId), d['approvalMac'], requirementsApprovalPayload(record))) { forgedRequirements.push({ seq: e.seq, claims, reason: 'bad_signature' }); continue; }
    requirementsApprovals.push({ ...record, seq: e.seq });
  }
  const judgeSuiteApprovals: ApprovalLedger['judgeSuiteApprovals'] = [];
  const forgedJudgeSuites: ApprovalLedger['forgedJudgeSuites'] = [];
  for (const e of events) {
    if (e.type !== 'judge.suite.approved') continue;
    const d = e.data;
    const record = judgeSuiteRecordOf(d);
    const claims = String(d['approvalId'] ?? 'unknown');
    if (record === null) { if (check) forgedJudgeSuites.push({ seq: e.seq, claims, reason: 'bad_signature' }); continue; }
    const why = refusal(e, d['approvalMac']);
    if (why !== null) { forgedJudgeSuites.push({ seq: e.seq, claims, reason: why }); continue; }
    // Fail closed: without a check there is no signature to believe, and a suite approval is never "trusted code handing in events" (library callers pass a check).
    if (!check || !check(judgeSuiteAsApproval(record, e.runId), d['approvalMac'], judgeSuiteApprovalPayload(record))) { forgedJudgeSuites.push({ seq: e.seq, claims, reason: 'bad_signature' }); continue; }
    judgeSuiteApprovals.push({ ...record, seq: e.seq });
  }
  return {
    approvals, forged, planApprovals, forgedPlans, requirementsApprovals, forgedRequirements, judgeSuiteApprovals, forgedJudgeSuites, keyTrust, keyProblem,
    signingScheme: timeline?.current ?? 'hmac', signingKeyUnavailable: timeline?.keyUnavailable ?? false, ignoredSchemeSelections: timeline?.ignored ?? [],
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
