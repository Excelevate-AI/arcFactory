// Shared by the signing tests: a real project state directory (a temp directory), a real HMAC approval key recorded by init, a real Ed25519 key
// sealed in `acl` mode (a real file; its protection is file permissions only), and records signed by the REAL signers. Nothing here fakes a
// signature: a forged record is made by editing an event or by signing with a different key.
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { Clock, RunEvent } from '../../src/domain/types.ts';
import { schemeSelectionPayload } from '../../src/domain/signingScheme.ts';
import type { SigningScheme } from '../../src/domain/signingScheme.ts';
import { planApprovalPayload, readApprovalLedger, signatureCheckFor } from '../../src/policy/index.ts';
import type { PlanApprovalRecord } from '../../src/policy/index.ts';
import {
  ed25519ApprovalSigner, ed25519MacOf, initApprovalKey, initSigningKey, loadEd25519Signer, openApprovalSigner, openApprovalVerifier, openEd25519Keys, openRunStore,
} from '../../src/store/index.ts';
import type { ApprovalSigner, LoadedEd25519Signer, RunStore } from '../../src/store/index.ts';
import { rmRetry } from '../rm-retry.ts';

export const T0 = '2026-12-06T10:00:00.000Z';
export const clock: Clock = { now: () => new Date(T0) };
export const SEAL = { mode: 'acl' as const };

export interface Project {
  root: string;
  stateDir: string;
  store: RunStore;
  events(): RunEvent[];
  hmac: ApprovalSigner;
}

/** A project whose HMAC approval key was created and recorded by init, as `arcfactory init` leaves it. */
export function project(t: TestContext, name = 'proj-ab12cd34'): Project {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'af-sign-')));
  t.after(() => rmRetry(root));
  const stateDir = path.join(root, 'arcfactory', 'projects', name);
  const made = initApprovalKey({ stateDir, clock });
  if (!made.ok) throw new Error(made.errors.join('; '));
  const store = openRunStore(stateDir, clock);
  const hmac = openApprovalSigner({ stateDir });
  if (!store.ok || !hmac.ok) throw new Error('project state could not be opened');
  const events = (): RunEvent[] => { const r = store.value.read(); if (!r.ok) throw new Error(r.errors.join('; ')); return r.value; };
  return { root, stateDir, store: store.value, events, hmac: hmac.value };
}

/** `arcfactory keys init`, at the library level. */
export async function createEd25519(p: Project): Promise<{ keyId: string; publicKeyPem: string }> {
  const r = await initSigningKey({ stateDir: p.stateDir, clock, seal: SEAL });
  if (!r.ok || r.value.kind !== 'created') throw new Error(`ed25519 key not created: ${r.ok ? r.value.kind : r.errors.join('; ')}`);
  return { keyId: r.value.keyId, publicKeyPem: r.value.publicKeyPem };
}

export async function loadSigner(p: Project): Promise<LoadedEd25519Signer> {
  const r = await loadEd25519Signer({ stateDir: p.stateDir, seal: SEAL });
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.value;
}

export const edSigner = async (p: Project): Promise<ApprovalSigner> => ed25519ApprovalSigner((await loadSigner(p)).signer, openEd25519Keys({ stateDir: p.stateDir }));

let n = 0;
/** A plan approval record signed with `signer`, appended to the log as a `plan.approved` event; returns the event. */
export function approvePlan(p: Project, signer: ApprovalSigner, revision: number, over: Partial<PlanApprovalRecord> = {}): RunEvent {
  n += 1;
  const record: PlanApprovalRecord = { projectId: 'proj-1', revision, approver: 'richard', approvalId: `pa-${n}`, at: T0, mapDigest: `${revision}`.padStart(64, 'a'), ...over };
  p.store.append({ type: 'plan.approved', runId: `plan-r${revision}`, data: { ...record, approvalMac: signer.sign(planApprovalPayload(record)) } });
  return p.events().at(-1)!;
}

/** `arcfactory keys select <scheme>`, at the library level: a selection signed with the Ed25519 key. */
export async function select(p: Project, scheme: SigningScheme, ordinal?: number): Promise<RunEvent> {
  const loaded = await loadSigner(p);
  const have = p.events().filter((e) => e.type === 'signing.scheme.selected').length;
  const sel = { scheme, ordinal: ordinal ?? have + 1, keyId: loaded.keyId, at: T0 };
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { ...sel, selectionMac: ed25519MacOf(loaded.signer, schemeSelectionPayload(sel)) } });
  return p.events().at(-1)!;
}

/** The ledger as the CLI reads it: the project's real verifier, over the events given (default: the log as it is). */
export function ledgerOf(p: Project, events: readonly RunEvent[] = p.events()) {
  const v = openApprovalVerifier({ stateDir: p.stateDir });
  if (!v.ok) throw new Error(v.errors.join('; '));
  return readApprovalLedger(events, signatureCheckFor(v.value));
}

/** A copy of the events with one event's data edited. */
export const edited = (events: readonly RunEvent[], seq: number, edit: (d: Record<string, unknown>) => void): RunEvent[] =>
  events.map((e) => { if (e.seq !== seq) return e; const copy = structuredClone(e); edit(copy.data); return copy; });
