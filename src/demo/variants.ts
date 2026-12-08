// Side runs of the same real controller on fresh fictional repos, in-process (no kill): the variant where the real
// configured test catches the seeded leak, and the blocked cases. Only the role outputs are simulated.
import { join } from 'node:path';
import { makeIdSource, runSlice } from '../controller/index.ts';
import type { ControllerDeps, RunOutcome } from '../controller/index.ts';
import type { CheckReceipt, Clock, RunEvent } from '../domain/types.ts';
import { readMap } from '../plan/index.ts';
import { loadPolicy } from '../project/index.ts';
import { openRunStore } from '../store/index.ts';
import type { DemoRepoOptions } from './fixture.ts';
import { approveDemoPlan, demoKeysDir } from './approval.ts';
import { authSources, createDemoRepo } from './fixture.ts';
import type { Step } from './roles.ts';
import { checkerPasses, demoRunner, makerWrites } from './roles.ts';
import type { RoleRunner } from '../bridge/index.ts';
import { readFileSync } from 'node:fs';
import { projectStatus, renderStatus } from '../status/index.ts';
import { approvalSignedPayload, openWaiting, readApprovalLedger, verifyApproval } from '../policy/index.ts';
import { resumeRun } from '../recovery/index.ts';
import { openApprovalSigner } from '../store/index.ts';
import type { Approval } from '../domain/types.ts';
import { DEMO_OWNER, SESSION_FILE, SESSION_SOURCE } from './fixture.ts';
import type { DemoResult } from './types.ts';

export const states = (rs: CheckReceipt[]): [string, string][] => rs.map((r) => [r.checkId, r.state]);

export interface SideRun { outcome: RunOutcome; events: RunEvent[]; receipts: CheckReceipt[]; statusText: string; readyClaim: string; packetText: string; packetStatus: string }

async function sideRun(dir: string, name: string, clock: Clock, runner: RoleRunner, repoOpts: DemoRepoOptions = {}): Promise<SideRun> {
  const repo = await createDemoRepo(join(dir, name, 'repo'), repoOpts);
  const stateDir = join(dir, name, 'state');
  const map = await readMap(repo.root);
  const policy = loadPolicy(repo.root);
  if (!map.ok || !policy.ok) throw new Error('demo repo is unreadable');
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const store = opened.value;
  const planApprovals = approveDemoPlan(map.value, stateDir, demoKeysDir(join(dir, name)), clock);
  const deps: ControllerDeps = {
    repoRoot: repo.root, stateDir, store, policy: policy.value, map: map.value, runner, clock, mode: 'autonomous', ids: makeIdSource(name), planApprovals,
  };
  const outcome = await runSlice(deps, { sliceId: 'S1', runId: `${name}-run-1` });
  const read = store.read();
  if (!read.ok) throw new Error(read.errors.join('; '));
  const status = projectStatus({ map: map.value, policy: policy.value, events: read.value, now: clock.now().toISOString() });
  const packetDir = outcome.packet?.dir;
  return {
    outcome, events: read.value, receipts: read.value.filter((e) => e.type === 'check.receipt').map((e) => e.data as unknown as CheckReceipt),
    statusText: renderStatus(status), readyClaim: status.ready.claim,
    packetText: packetDir ? readFileSync(join(packetDir, 'proof-packet.md'), 'utf8') : '',
    packetStatus: packetDir ? (JSON.parse(readFileSync(join(packetDir, 'proof-packet.json'), 'utf8')) as { status: string }).status : 'none',
  };
}

/** The seeded leak is in the direct read, which the configured tenant-denial check exercises: the real check fails. */
export function realCheckCatches(dir: string, clock: Clock): Promise<SideRun> {
  return sideRun(dir, 'variant-real-check', clock, demoRunner({ makers: [makerWrites(authSources.leakyRead), makerWrites(authSources.good)], checkers: [checkerPasses()] }));
}

/** The test runner for CHK-tenant-denial does not exist on this machine: the receipt is blocked, never pass. */
export function testRunnerFault(dir: string, clock: Clock): Promise<SideRun> {
  return sideRun(dir, 'blocked-test-runner', clock, demoRunner({ makers: [makerWrites(authSources.good)], checkers: [] }), { testRunnerFault: true });
}

/** The maker role returns something that is not a bridge result. */
export function malformedRoleResult(dir: string, clock: Clock): Promise<SideRun> {
  const garbage: Step = () => ({ note: 'I fixed it, trust me' });
  return sideRun(dir, 'blocked-malformed-role', clock, demoRunner({ makers: [garbage], checkers: [] }));
}

/**
 * A slice under `src/auth/` opens the security_review gate: the run stops at `gate_open` with the candidate preserved.
 * The harness then acts as the stated fictional approver `demo-owner`: first an approval for a head that is NOT the candidate
 * (signed with the real approval key, so only its binding can refuse it), then the exact one. Both are recorded as the real
 * signed `approval.granted` events and read back through the real ledger; `resumeRun` completes the run without re-running
 * a role. The approvals are simulated (a harness, not a person); the signing, the refusal and the completion are the controller's.
 */
export async function gatePath(dir: string, clock: Clock): Promise<DemoResult['gatePath']> {
  const root = join(dir, 'gate-path');
  const repo = await createDemoRepo(join(root, 'repo'), { gateSlice: true });
  const stateDir = join(root, 'state');
  const map = await readMap(repo.root);
  const policy = loadPolicy(repo.root);
  if (!map.ok || !policy.ok) throw new Error('demo repo is unreadable');
  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const store = opened.value;
  const keysDir = demoKeysDir(root);
  const signer = openApprovalSigner({ stateDir, keysDir });
  if (!signer.ok) throw new Error(signer.errors.join('; '));
  const calls = { maker: 0, checker: 0 };
  const counted = (role: 'maker' | 'checker', step: Step): Step => (inv) => { calls[role] += 1; return step(inv); };
  const runner = demoRunner({ makers: [counted('maker', makerWrites(SESSION_SOURCE, SESSION_FILE))], checkers: [counted('checker', checkerPasses())] });
  const planApprovals = approveDemoPlan(map.value, stateDir, keysDir, clock);
  const deps: ControllerDeps = {
    repoRoot: repo.root, stateDir, store, policy: policy.value, map: map.value, runner, clock, mode: 'guided', ids: makeIdSource('gate'), planApprovals,
  };
  const RUN = 'gate-path-run-1';
  const readEvents = (): RunEvent[] => { const e = store.read(); if (!e.ok) throw new Error(e.errors.join('; ')); return e.value; };
  const check = (_a: Approval, mac: unknown, signed?: unknown): boolean => signed !== undefined && signer.value.verify(signed, mac);
  const waitingGates = (): RunEvent[] => openWaiting(readEvents(), readApprovalLedger(readEvents(), check)).filter((w) => String(w.data['action']).startsWith('gate:'));

  const first = await runSlice(deps, { sliceId: 'S5', runId: RUN });
  const candidate = first.candidate;
  if (!candidate) throw new Error(`the gate-path slice produced no candidate: ${first.label} ${first.stopReason ?? ''}`);
  const gates = waitingGates();
  const waitingId = String(gates[0]?.data['id']);
  const readyClaimAtGate = projectStatus({ map: map.value, policy: policy.value, events: readEvents(), now: clock.now().toISOString() }).ready.claim;

  const grant = (waiting: string, approval: Approval): void => {
    const data = { id: waiting, approvalId: approval.id, action: approval.action, target: approval.target, ...(approval.candidateHead ? { candidateHead: approval.candidateHead } : {}), approval };
    store.append({ type: 'approval.granted', runId: RUN, sliceId: 'S5', data: { ...data, approvalMac: signer.value.sign(approvalSignedPayload(data)) } });
  };
  const at = clock.now();
  const approvalFor = (id: string, head: string): Approval => ({
    id, approver: DEMO_OWNER, action: 'gate:security_review', target: 'slice:S5', scope: 'slice:S5', candidateHead: head,
    planRevision: map.value.revision, runId: RUN, grantedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 3_600_000).toISOString(),
  });
  const request = { action: 'gate:security_review', target: 'slice:S5', scope: 'slice:S5', candidateHead: candidate.head, planRevision: map.value.revision };

  // A signed approval for a head that is not this candidate (the base commit): the binding refuses it, the gate stays open.
  const wrong = approvalFor('demo-gate-approval-wrong-head', candidate.base);
  const verdict = verifyApproval(wrong, request, { now: at.toISOString(), runId: RUN, candidateHead: candidate.head, planRevision: map.value.revision });
  grant('demo-gate-grant-wrong-head', wrong);
  const afterWrong = await resumeRun(deps, { signatureCheck: check });
  const stillWaiting = waitingGates().some((w) => w.data['action'] === 'gate:security_review');

  // The exact approval for this candidate, then resume.
  const exact = approvalFor('demo-gate-approval-exact', candidate.head);
  grant(waitingId, exact);
  const afterExact = await resumeRun(deps, { signatureCheck: check });
  const claim = projectStatus({ map: map.value, policy: policy.value, events: readEvents(), now: clock.now().toISOString() }).ready.claim;
  return {
    changedPaths: candidate.changedPaths, candidateHead: candidate.head, firstStop: first.stopReason ?? 'none',
    openGates: gates.map((w) => String(w.data['action']).slice('gate:'.length)), readyClaimAtGate, waitingAction: String(gates[0]?.data['action']),
    makerCalls: calls.maker, checkerCalls: calls.checker,
    wrongHead: {
      head: candidate.base, signed: readApprovalLedger(readEvents(), check).approvals.some((a) => a.id === wrong.id), verdictOk: verdict.ok,
      errors: verdict.ok ? [] : verdict.errors, resumedLabel: afterWrong.outcome?.label ?? 'none', stopReason: afterWrong.outcome?.stopReason ?? 'none', stillWaiting,
    },
    exact: {
      approver: exact.approver, signed: readApprovalLedger(readEvents(), check).approvals.some((a) => a.id === exact.id), candidateHead: exact.candidateHead ?? '',
      resumedLabel: afterExact.outcome?.label ?? 'none', finalHead: afterExact.outcome?.candidate?.head ?? '', readyClaim: claim,
    },
  };
}
