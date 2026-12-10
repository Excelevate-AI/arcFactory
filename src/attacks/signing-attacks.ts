import { join } from 'node:path';
import { schemeSelectionPayload } from '../domain/signingScheme.ts';
import type { Clock, RunEvent } from '../domain/types.ts';
import { planApprovalPayload, readApprovalLedger, signatureCheckFor } from '../policy/index.ts';
import type { PlanApprovalRecord } from '../policy/index.ts';
import { generateSigningKeyPair, keyIdOf } from '../seal/index.ts';
import {
  ed25519ApprovalSigner, ed25519MacOf, initApprovalKey, initSigningKey, loadEd25519Signer, openApprovalSigner, openApprovalVerifier, openEd25519Keys, openRunStore,
} from '../store/index.ts';
import type { ApprovalSigner, ApprovalVerifier, RunStore } from '../store/index.ts';
import type { Attack, AttackEnv } from './types.ts';

const T0 = '2026-12-10T10:00:00.000Z';
const clock: Clock = { now: () => new Date(T0) };

interface SignedProject {
  stateDir: string;
  store: RunStore;
  events(): RunEvent[];
  hmac: ApprovalSigner;
  ed: ApprovalSigner;
  keyId: string;
  verifier: ApprovalVerifier;
}

const must = <T>(r: { ok: true; value: T } | { ok: false; errors: string[] }, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${r.errors.join('; ')}`);
  return r.value;
};

/**
 * A real project state directory in a temporary directory: the HMAC approval key as `arcfactory init` leaves it, and an Ed25519 key sealed in `acl` mode (a
 * real file whose protection is file permissions only). Every record below is signed by the real signers; nothing is faked except that the
 * state directory is temporary.
 */
async function signedProject(env: AttackEnv): Promise<SignedProject> {
  const root = env.scratch('af-atk-sign-');
  const stateDir = join(root, 'arcfactory', 'projects', 'proj-ab12cd34');
  must(initApprovalKey({ stateDir, clock }), 'the HMAC key');
  const opened = openRunStore(stateDir, clock);
  const store = must(opened, 'the run store');
  const hmac = must(openApprovalSigner({ stateDir }), 'the HMAC signer');
  const made = must(await initSigningKey({ stateDir, clock, seal: { mode: 'acl' } }), 'the Ed25519 key');
  if (made.kind !== 'created') throw new Error(`the Ed25519 key was not created (${made.kind})`);
  const loaded = must(await loadEd25519Signer({ stateDir, seal: { mode: 'acl' } }), 'the Ed25519 signer');
  const ed = ed25519ApprovalSigner(loaded.signer, openEd25519Keys({ stateDir }));
  const verifier = must(openApprovalVerifier({ stateDir }), 'the verifier');
  const events = (): RunEvent[] => must(store.read(), 'the run log');
  return { stateDir, store, events, hmac, ed, keyId: loaded.keyId, verifier };
}

let counter = 0;
function approvePlan(p: SignedProject, signer: ApprovalSigner, revision: number): RunEvent {
  counter += 1;
  const record: PlanApprovalRecord = { projectId: 'proj-attacks', revision, approver: 'Owner', approvalId: `pa-${counter}`, at: T0, mapDigest: `${revision}`.padStart(64, 'a') };
  p.store.append({ type: 'plan.approved', runId: `plan-r${revision}`, data: { ...record, approvalMac: signer.sign(planApprovalPayload(record)) } });
  return p.events().at(-1)!;
}

async function selectEd25519(p: SignedProject): Promise<void> {
  const loaded = must(await loadEd25519Signer({ stateDir: p.stateDir, seal: { mode: 'acl' } }), 'the Ed25519 signer');
  const sel = { scheme: 'ed25519' as const, ordinal: 1, keyId: loaded.keyId, at: T0 };
  p.store.append({ type: 'signing.scheme.selected', runId: 'project-key', data: { ...sel, selectionMac: ed25519MacOf(loaded.signer, schemeSelectionPayload(sel)) } });
}

const edited = (events: readonly RunEvent[], seq: number, change: (data: Record<string, unknown>) => void): RunEvent[] =>
  events.map((e) => {
    if (e.seq !== seq) return e;
    const data = { ...e.data };
    change(data);
    return { ...e, data };
  });

export const hmacAfterEd25519OptIn: Attack = {
  id: 'A09',
  name: 'hmac-approval-after-ed25519-opt-in',
  tries: 'After the owner opted in to Ed25519, someone who holds only the HMAC key appends an HMAC-signed plan approval to the run log.',
  guard: 'src/policy/ledger.ts readApprovalLedger with the scheme check of the verifier (an HMAC record after an Ed25519 selection is refused as scheme_downgrade)',
  control: { kind: 'seam', note: 'The real ledger is read with the real verifier, minus its optional macInfo (the scheme check the ledger had before the downgrade rule: "absent: every MAC is treated as HMAC"). The HMAC signature itself still verifies.' },
  notShown: 'It does not show that a maker running as the owner cannot read the sealed Ed25519 key (it can; N9 and N10 stay open). It shows that HMAC alone is no longer enough to approve after the opt-in.',
  async run(guard, env) {
    const p = await signedProject(env);
    await selectEd25519(p);
    const selectedAt = p.events().at(-1)!.seq;
    const hmacRecord = approvePlan(p, p.hmac, 1);
    const genuine = approvePlan(p, p.ed, 2);
    const check = signatureCheckFor(p.verifier);
    if (guard === 'off') delete check.macInfo;
    const ledger = readApprovalLedger(p.events(), check);
    if (guard === 'on' && !ledger.planApprovals.some((r) => r.revision === 2)) throw new Error('the shipped ledger did not believe a genuine Ed25519 approval');
    return {
      attempted: hmacRecord.seq > selectedAt && genuine.seq > hmacRecord.seq,
      signals: { hmacApprovalAfterOptInCounts: ledger.planApprovals.some((r) => r.revision === 1) },
      detail: `HMAC plan approval at event ${hmacRecord.seq}, after the Ed25519 selection at event ${selectedAt}`,
    };
  },
};

export const tamperedSignedRecord: Attack = {
  id: 'A10',
  name: 'tampered-signed-record',
  tries: 'An Ed25519-signed approval is edited in the run log: the approver and revision are changed (payload), or the signature is relabelled with another key id.',
  guard: 'src/policy/ledger.ts readApprovalLedger with the verifier\'s signature check (src/store/signing.ts: the payload and the key id are inside the signature)',
  control: { kind: 'seam', note: 'The real ledger is read with no signature check, the library mode its own comment describes ("without check nothing is verified"). Nothing is replaced.' },
  notShown: 'It does not show that a signing key cannot be stolen, and a process that can write both the log and the key directory (a same-user maker) is outside this attack (N9, N10). It shows that editing a record that stays signed by a trusted key is detected.',
  async run(guard, env) {
    const p = await signedProject(env);
    const good = approvePlan(p, p.ed, 1);
    const all = p.events();
    const mac = good.data['approvalMac'] as string;
    const strangerKeyId = keyIdOf(generateSigningKeyPair().publicKeyPem);
    const payloadEdited = edited(all, good.seq, (d) => { d['approver'] = 'mallory'; d['revision'] = 99; });
    const keyIdSwapped = edited(all, good.seq, (d) => { d['approvalMac'] = mac.replace(p.keyId, strangerKeyId); });
    const read = (events: RunEvent[]) => readApprovalLedger(events, guard === 'on' ? signatureCheckFor(p.verifier) : undefined);
    if (guard === 'on' && !read(all).planApprovals.some((r) => r.revision === 1)) throw new Error('the shipped ledger did not believe the untampered Ed25519 approval');
    return {
      attempted: mac.startsWith(`ed25519:v1:${p.keyId}:`),
      signals: {
        editedPayloadBelieved: read(payloadEdited).planApprovals.some((r) => r.approver === 'mallory' && r.revision === 99),
        swappedKeyIdBelieved: read(keyIdSwapped).planApprovals.some((r) => r.revision === 1),
      },
      detail: `event ${good.seq} edited (approver and revision), and with its key id replaced`,
    };
  },
};

export const SIGNING_ATTACKS = [hmacAfterEd25519OptIn, tamperedSignedRecord] as const;
