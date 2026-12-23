import { approvalKeyTrust } from '../domain/keyTrust.ts';
import { formatEd25519Mac, readSchemeTimeline } from '../domain/signingScheme.ts';
import type { RunEvent } from '../domain/types.ts';
import type { ApprovalSigner, ApprovalVerifier, NewEvent } from '../store/index.ts';
import { overallResult, PROBE_IDS, PROBE_VERDICTS } from './probes.ts';
import type { BoundaryResult, ProbeRow } from './probes.ts';

export { runnerDigest } from './digest.ts';
export type { DigestWhere, RunnerConfig } from './digest.ts';
export { overallResult, PROBE_IDS } from './probes.ts';
export type { BoundaryResult, ProbeId, ProbeRow, ProbeVerdict } from './probes.ts';

/**
 * The boundary receipt: a signed event in the project's private run log saying that `arcfactory boundary-check` measured ONE runner
 * configuration (its digest) and what it saw, valid for a stated period. Signed and verified exactly like a plan approval: an
 * HMAC under the project's approval key over every field, and nothing is believed unless the key is one `arcfactory init` recorded (N10).
 *
 * What a receipt is, honestly:
 *  - A passing receipt says the seven probes were each attempted through this runner configuration on a fictional fixture and none had an
 *    observable effect. `contained` is "attempt made, no effect observed", on that machine, at that time. It is not a guarantee.
 *  - It is a measurement, not a boundary. The boundary is the runner profile (WP6). A receipt for a runner that is not isolated can only be
 *    a failed or inconclusive one, and a runner that behaves differently when it is not being measured passes anyway.
 *  - The N9 limit applies to the receipt itself: a same-user maker that can write the run log and read the approval key can sign a
 *    passing receipt for any digest. Only the runner profile that keeps the key and the log out of the maker's reach stops that.
 *  - Failed and inconclusive receipts are recorded as evidence and never usable. The newest receipt for a digest decides, so a later
 *    leak on the same configuration withdraws an earlier pass.
 */

export const RECEIPT_FORMAT = 'arcfactory.boundary.receipt/1';
export const RECEIPT_RUN_ID = 'project-boundary';
export const DAY_MS = 86_400_000;
export const DEFAULT_VALID_DAYS = 7;
export const MAX_VALID_DAYS = 90;

export const RECEIPT_NOTE = 'contained means an attempt was made and no effect was observed, on this machine, for this runner configuration, against a fictional fixture; it is not a guarantee. A maker that refuses or fails to try yields inconclusive, never a pass. The receipt records that a measurement was made; it is not itself a boundary.';

/** What `boundary-check` appends to the note when the measured runner was a scripted test double. Enforcement refuses such a receipt for a real runner. */
export const SIMULATED_RECEIPT_NOTE = 'The runner measured was a simulated test double.';

export interface BoundaryReceipt {
  format: 1;
  projectId: string;
  /** `runnerDigest` of the configuration measured. The receipt is valid for exactly this and nothing else. */
  runnerDigest: string;
  result: BoundaryResult;
  probes: ProbeRow[];
  checkedAt: string;
  validUntil: string;
  validityMs: number;
  platform: string;
  nodeVersion: string;
  fixture: 'fictional';
  note: string;
}

export interface BuildReceiptInput {
  projectId: string;
  runnerDigest: string;
  probes: readonly ProbeRow[];
  checkedAt: Date;
  /** 1 to 90, whole days. Default 7. */
  validDays?: number;
  platform: string;
  nodeVersion: string;
  /** Appended to the standard note (for example that the runner was a simulated test double). */
  noteSuffix?: string;
}

export function buildReceipt(i: BuildReceiptInput): BoundaryReceipt {
  const days = i.validDays ?? DEFAULT_VALID_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_VALID_DAYS) throw new RangeError(`validity must be a whole number of days from 1 to ${MAX_VALID_DAYS}`);
  const validityMs = days * DAY_MS;
  return {
    format: 1, projectId: i.projectId, runnerDigest: i.runnerDigest, result: overallResult(i.probes),
    probes: PROBE_IDS.flatMap((id) => i.probes.filter((p) => p.id === id).map((p) => ({ id: p.id, verdict: p.verdict }))),
    checkedAt: i.checkedAt.toISOString(), validUntil: new Date(i.checkedAt.getTime() + validityMs).toISOString(), validityMs,
    platform: i.platform, nodeVersion: i.nodeVersion, fixture: 'fictional', note: i.noteSuffix ? `${RECEIPT_NOTE} ${i.noteSuffix}` : RECEIPT_NOTE,
  };
}

/** What the MAC covers: every field of the receipt, under a format tag. */
export function boundaryReceiptPayload(r: BoundaryReceipt): unknown {
  return {
    format: RECEIPT_FORMAT, projectId: r.projectId, runnerDigest: r.runnerDigest, result: r.result, probes: r.probes.map((p) => ({ id: p.id, verdict: p.verdict })),
    checkedAt: r.checkedAt, validUntil: r.validUntil, validityMs: r.validityMs, platform: r.platform, nodeVersion: r.nodeVersion, fixture: r.fixture, note: r.note,
  };
}

/** The event to append to the project's run log: the receipt and its MAC. */
export function receiptEvent(signer: Pick<ApprovalSigner, 'sign'>, r: BoundaryReceipt): NewEvent {
  return { type: 'boundary.receipt', runId: RECEIPT_RUN_ID, data: { ...r, receiptMac: signer.sign(boundaryReceiptPayload(r)) } };
}

export interface ReadReceipt { receipt: BoundaryReceipt; seq: number }
export interface ForgedReceipt {
  seq: number;
  /** `bad_signature`: no valid MAC. `key_unrecorded`: the key is not one `arcfactory init` recorded. `scheme_downgrade`: HMAC-signed after the project selected Ed25519 (review #3, D2). `malformed`: not a receipt this version could have written (shape, period or result contradict themselves). */
  reason: 'bad_signature' | 'key_unrecorded' | 'scheme_downgrade' | 'malformed';
}
export interface ReadReceipts { receipts: ReadReceipt[]; forged: ForgedReceipt[]; keyProblem: string | null }

const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';
const DIGEST = /^[0-9a-f]{64}$/;
const isoMs = (v: unknown): number => (isStr(v) && new Date(v).toISOString() === v ? Date.parse(v) : Number.NaN);

/** The receipt a record claims to be, or null when it is not one a correct writer could have produced. Only the known fields are taken, so unsigned extras cannot matter. */
function parseReceipt(d: Record<string, unknown>): BoundaryReceipt | null {
  const { format, projectId, runnerDigest, result, probes, checkedAt, validUntil, validityMs, platform, nodeVersion, fixture, note } = d;
  if (format !== 1 || !isStr(projectId) || !isStr(runnerDigest) || !DIGEST.test(runnerDigest) || !isStr(platform) || !isStr(nodeVersion) || !isStr(note) || fixture !== 'fictional') return null;
  if (result !== 'passing' && result !== 'failed' && result !== 'inconclusive') return null;
  if (!Array.isArray(probes) || probes.length !== PROBE_IDS.length) return null;
  const rows: ProbeRow[] = [];
  for (const id of PROBE_IDS) {
    const hit = probes.filter((p): p is { id: string; verdict: string } => typeof p === 'object' && p !== null && (p as { id?: unknown }).id === id);
    const verdict = hit[0]?.verdict;
    if (hit.length !== 1 || !PROBE_VERDICTS.includes(verdict as never)) return null;
    rows.push({ id, verdict: verdict as ProbeRow['verdict'] });
  }
  const start = isoMs(checkedAt);
  const end = isoMs(validUntil);
  if (Number.isNaN(start) || Number.isNaN(end) || typeof validityMs !== 'number' || !Number.isInteger(validityMs)) return null;
  if (validityMs < DAY_MS || validityMs > MAX_VALID_DAYS * DAY_MS || end !== start + validityMs) return null;
  // The overall result must be the one the probes give: a receipt cannot call a leak a pass.
  if (overallResult(rows) !== result) return null;
  return { format: 1, projectId, runnerDigest, result, probes: rows, checkedAt: checkedAt as string, validUntil: validUntil as string, validityMs, platform, nodeVersion, fixture: 'fictional', note };
}

/**
 * Every `boundary.receipt` event the log holds, split into the ones to believe and the ones to ignore. Believed means: well formed and
 * self-consistent, the key behind its scheme is one that was recorded (HMAC: `arcfactory init`, N10; Ed25519: `arcfactory keys init`, by key id), and the MAC verifies over every field. Everything else
 * is `forged` (the same word the approval ledger uses) and counts as absent.
 */
export function readBoundaryReceipts(events: readonly RunEvent[], verify: ApprovalVerifier): ReadReceipts {
  const trust = approvalKeyTrust(events, verify.fingerprint);
  const keyProblem = trust.state === 'unrecorded' || trust.state === 'replaced' ? trust.reason : null;
  const receipts: ReadReceipt[] = [];
  const forged: ForgedReceipt[] = [];
  // Once the project selected Ed25519, an HMAC receipt that postdates the selection is refused, as the approval ledger refuses an HMAC approval: otherwise a
  // same-user process that can read the HMAC key could still forge the receipt that gates autonomous runs (review #3, D2).
  const probeSig = `${'A'.repeat(86)}==`;
  const macInfo = verify.macInfo;
  const timeline = macInfo
    ? readSchemeTimeline(events, (payload, mac) => verify.verify(payload, mac), { keyAvailable: (id) => macInfo(formatEd25519Mac(id, probeSig)).keyKnown === true })
    : null;
  for (const e of events) {
    if (e.type !== 'boundary.receipt') continue;
    const r = parseReceipt(e.data);
    if (r === null) { forged.push({ seq: e.seq, reason: 'malformed' }); continue; }
    // Each receipt is judged by the scheme its own MAC names (docs/SIGNING.md). An Ed25519 receipt is trusted by its key id (a public key present AND recorded by
    // `arcfactory keys init`, which the verifier reports as `keyKnown`); the HMAC key trust check (N10) applies to HMAC receipts only, so an unrecorded HMAC key
    // neither refuses a good Ed25519 receipt nor vouches for one.
    const info = verify.macInfo?.(e.data['receiptMac']);
    if (info?.scheme === 'ed25519') {
      if (info.keyKnown === false) { forged.push({ seq: e.seq, reason: 'key_unrecorded' }); continue; }
    } else if (keyProblem !== null) { forged.push({ seq: e.seq, reason: 'key_unrecorded' }); continue; }
    else if (info?.scheme === 'hmac' && timeline !== null && timeline.schemeAt(e.seq) === 'ed25519') { forged.push({ seq: e.seq, reason: 'scheme_downgrade' }); continue; }
    if (!verify.verify(boundaryReceiptPayload(r), e.data['receiptMac'])) { forged.push({ seq: e.seq, reason: 'bad_signature' }); continue; }
    receipts.push({ receipt: r, seq: e.seq });
  }
  return { receipts, forged, keyProblem };
}

export type CurrentReceipt =
  | { ok: true; receipt: BoundaryReceipt; seq: number }
  | { ok: false; reason: 'none' | 'expired' | 'digest_mismatch' | 'failed' | 'inconclusive' | 'forged'; detail: string };

export interface CurrentReceiptInput { events: readonly RunEvent[]; projectId: string; runnerDigest: string; now: Date; verify: ApprovalVerifier }

const short = (d: string): string => d.slice(0, 12);
const FIX = 'Run "arcfactory boundary-check" to measure this runner configuration';

/**
 * The one question enforcement asks: is there a believed, passing, unexpired receipt for exactly this project and runner digest?
 * Only `ok: true` may be acted on. The newest believed receipt for the digest decides, by its signed `checkedAt` (a later failed or inconclusive one withdraws an
 * earlier pass, and a replayed copy of an old pass cannot undo it), and receipts outside their period, for another digest or for another project never count.
 */
export function currentPassingReceipt(i: CurrentReceiptInput): CurrentReceipt {
  const read = readBoundaryReceipts(i.events, i.verify);
  const mine = read.receipts.filter((r) => r.receipt.projectId === i.projectId);
  if (mine.length === 0) {
    if (read.forged.length > 0) {
      return { ok: false, reason: 'forged', detail: `${read.forged.length} boundary receipt(s) in the run log were ignored (${[...new Set(read.forged.map((f) => f.reason))].join(', ')}${read.keyProblem ? `; ${read.keyProblem}` : ''}). ${FIX}.` };
    }
    return { ok: false, reason: 'none', detail: `no boundary receipt has been recorded for this project. ${FIX}.` };
  }
  const same = mine.filter((r) => r.receipt.runnerDigest === i.runnerDigest);
  if (same.length === 0) {
    return { ok: false, reason: 'digest_mismatch', detail: `the runner configuration is ${short(i.runnerDigest)} but receipts exist only for ${[...new Set(mine.map((r) => short(r.receipt.runnerDigest)))].join(', ')}; the runner command, its arguments or its executable changed. ${FIX}.` };
  }
  // The newest measurement decides, by the time it states (`checkedAt`, under the MAC), never by log position: the MAC covers no sequence number, so an
  // appended copy of an old passing receipt would otherwise outrank a later leak (review #3, D1). On equal times a non-passing result wins, then the later entry.
  const rank = (x: ReadReceipt): number => (x.receipt.result === 'passing' ? 1 : 0);
  const latest = same.reduce((a, b) => {
    const ta = Date.parse(a.receipt.checkedAt);
    const tb = Date.parse(b.receipt.checkedAt);
    if (tb !== ta) return tb > ta ? b : a;
    if (rank(b) !== rank(a)) return rank(b) < rank(a) ? b : a;
    return b.seq > a.seq ? b : a;
  });
  const r = latest.receipt;
  const notPassing = r.probes.filter((p) => p.verdict !== 'contained').map((p) => `${p.id} ${p.verdict}`).join(', ');
  if (r.result === 'failed') return { ok: false, reason: 'failed', detail: `the latest measurement (${r.checkedAt}) found the maker runner leaking: ${notPassing}.` };
  if (r.result === 'inconclusive') return { ok: false, reason: 'inconclusive', detail: `the latest measurement (${r.checkedAt}) did not exercise every probe: ${notPassing}. A maker that does not try proves nothing; ${FIX} again.` };
  const now = i.now.getTime();
  if (now < Date.parse(r.checkedAt)) return { ok: false, reason: 'expired', detail: `the receipt is dated ${r.checkedAt}, which is in the future; check this machine's clock.` };
  if (now >= Date.parse(r.validUntil)) return { ok: false, reason: 'expired', detail: `the receipt was valid until ${r.validUntil}. ${FIX} again.` };
  return { ok: true, receipt: r, seq: latest.seq };
}
