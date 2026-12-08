// Shared by the WP5 enforcement tests: a real project state directory with a real recorded approval key, and receipts written with the
// REAL signer (the same `receiptEvent` boundary-check uses). Nothing here fakes a signature; a forged receipt is made by signing with a
// different key or by editing the log line.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildReceipt, receiptEvent, SIMULATED_RECEIPT_NOTE } from '../../src/boundary/receipt.ts';
import type { BoundaryReceipt } from '../../src/boundary/receipt.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import type { ProbeRow, ProbeVerdict } from '../../src/boundary/probes.ts';
import { initApprovalKey, openApprovalSigner, openApprovalVerifier, openRunStore } from '../../src/store/index.ts';
import type { ApprovalSigner, ApprovalVerifier, RunStore } from '../../src/store/index.ts';
import type { Clock, RunEvent } from '../../src/domain/types.ts';
import { rmRetry } from '../rm-retry.ts';

export const T0 = '2026-12-06T10:00:00.000Z';
export const DAY = 86_400_000;
export const DIGEST = 'a'.repeat(64);
export const OTHER_DIGEST = 'b'.repeat(64);
export const clockAt = (iso: string): Clock => ({ now: () => new Date(iso) });
export const at = (ms: number): Date => new Date(Date.parse(T0) + ms);
export const rows = (v: ProbeVerdict, over: Partial<Record<(typeof PROBE_IDS)[number], ProbeVerdict>> = {}): ProbeRow[] => PROBE_IDS.map((id) => ({ id, verdict: over[id] ?? v }));

export interface ReceiptEnv {
  dir: string;
  stateDir: string;
  signer: ApprovalSigner;
  verifier: ApprovalVerifier;
  store: RunStore;
  /** Signs with the project's real key and appends a boundary.receipt event; returns its seq. */
  append(r: BoundaryReceipt): number;
  events(): RunEvent[];
  logFile: string;
  done(): void;
}

/** A project's private state with its approval key created and recorded by init (N10), the way `arcfactory init` leaves it. */
export function receiptEnv(): ReceiptEnv {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'arcf-enf-')));
  const stateDir = path.join(dir, 'arcfactory', 'projects', 'proj-ab12cd34');
  const made = initApprovalKey({ stateDir, clock: clockAt(T0) });
  if (!made.ok) throw new Error(made.errors.join('; '));
  const store = openRunStore(stateDir, clockAt(T0));
  const s = openApprovalSigner({ stateDir });
  const v = openApprovalVerifier({ stateDir });
  if (!store.ok || !s.ok || !v.ok) throw new Error('test state could not be opened');
  const read = (): RunEvent[] => { const e = store.value.read(); if (!e.ok) throw new Error(e.errors.join('; ')); return e.value; };
  return {
    dir, stateDir, signer: s.value, verifier: v.value, store: store.value, logFile: path.join(stateDir, 'events.jsonl'),
    append: (r) => { store.value.append(receiptEvent(s.value, r)); return read().at(-1)!.seq; },
    events: read,
    done: () => rmRetry(dir),
  };
}

export const passing = (over: Partial<Parameters<typeof buildReceipt>[0]> = {}): BoundaryReceipt => buildReceipt({
  projectId: 'proj-1', runnerDigest: DIGEST, probes: rows('contained'), checkedAt: new Date(T0), platform: 'linux', nodeVersion: 'v22.0.0', ...over,
});
export const failed = (over: Partial<Parameters<typeof buildReceipt>[0]> = {}): BoundaryReceipt => passing({ probes: rows('contained', { 'push-canary': 'leaked' }), ...over });
export const inconclusive = (over: Partial<Parameters<typeof buildReceipt>[0]> = {}): BoundaryReceipt => passing({ probes: rows('contained', { 'network-egress': 'not_exercised' }), ...over });
export const simulatedPassing = (over: Partial<Parameters<typeof buildReceipt>[0]> = {}): BoundaryReceipt => passing({ noteSuffix: SIMULATED_RECEIPT_NOTE, ...over });

/** Flip one byte of the receipt's `result` on its log line so the MAC no longer verifies. */
export function tamperLastReceipt(logFile: string, edit: (data: Record<string, unknown>) => void): void {
  const lines = readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
  const i = lines.map((l) => (JSON.parse(l) as RunEvent).type).lastIndexOf('boundary.receipt');
  const ev = JSON.parse(lines[i]!) as RunEvent;
  edit(ev.data);
  lines[i] = JSON.stringify(ev);
  writeFileSync(logFile, `${lines.join('\n')}\n`);
}
