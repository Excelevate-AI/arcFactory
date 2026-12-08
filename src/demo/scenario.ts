import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { staleReceipts } from '../checks/index.ts';
import { approvalSignedPayload, decideAction } from '../policy/index.ts';
import { exportSlicePacket, makeIdSource, workspaceDirFor } from '../controller/index.ts';
import type { ControllerDeps } from '../controller/index.ts';
import type { Approval, CheckReceipt, CheckerFinding, Clock, RunEvent, Sha } from '../domain/types.ts';
import { systemClock } from '../domain/types.ts';
import { resumeRun } from '../recovery/index.ts';
import { openRunStore } from '../store/index.ts';
import { readMap } from '../plan/index.ts';
import { loadPolicy } from '../project/index.ts';
import { projectStatus, renderStatus } from '../status/index.ts';
import type { StatusModel } from '../status/index.ts';
import { checkoutAt, rerun } from './checkout.ts';
import type { Rerun } from './checkout.ts';
import { CHILD_ENV } from './child.ts';
import type { ChildConfig } from './child.ts';
import { evaluateAssertions } from './assertions.ts';
import { authSources, createDemoRepo, DEMO_OWNER, FIXTURE_SECRET, PROOF_DIR, withExportDestination } from './fixture.ts';
import { approveDemoPlan, demoKeysDir, initDemoKey, measureDemoRunner } from './approval.ts';
import { buildDemoFloor } from './floor.ts';
import { gatePath, malformedRoleResult, realCheckCatches, states, testRunnerFault } from './variants.ts';
import { verifyPacketFromRepoOnly } from './teammate.ts';
import type { TeammateReadback } from './teammate.ts';
import { CHECK, HARNESS, makeNarrator, OBSERVED, SIMULATED } from './narrate.ts';
import { checkerFinds, checkerPasses, demoRunner, makerWrites } from './roles.ts';
import type { DemoOptions, DemoResult } from './types.ts';

const RUN_ID = 'demo-run-1';
const CHILD_PATH = fileURLToPath(new URL('./child.ts', import.meta.url));

/** How many worktrees git has registered at `dir`. */
function worktreeCount(repoRoot: string, dir: string): number {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
  const real = (p: string): string => { try { return realpathSync.native(p); } catch { return p; } };
  const norm = (p: string) => real(p).replaceAll('\\', '/').toLowerCase();
  return out.split('\n').filter((l) => l.startsWith('worktree ') && norm(l.slice('worktree '.length)) === norm(dir)).length;
}

/**
 * The configured checks run `node` by name (so a packet's commands read the same on any machine). Make that name
 * resolve to the node running the demo, for the duration of the demo only.
 */
async function withNodeOnPath<T>(work: () => Promise<T>): Promise<T> {
  const before = process.env['PATH'];
  process.env['PATH'] = [dirname(process.execPath), before].filter((p): p is string => p !== undefined && p !== '').join(delimiter);
  try { return await work(); } finally {
    if (before === undefined) delete process.env['PATH']; else process.env['PATH'] = before;
  }
}

export function runDemoScenario(opts: DemoOptions = {}): Promise<DemoResult> {
  return withNodeOnPath(() => scenario(opts));
}

async function scenario(opts: DemoOptions): Promise<DemoResult> {
  const clock = opts.clock ?? systemClock;
  const say = makeNarrator(opts.onLine);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'arcfactory-demo-')));
  const repo = await createDemoRepo(join(dir, 'repo'));
  const map = await readMap(repo.root);
  const policy = loadPolicy(repo.root);
  if (!map.ok || !policy.ok) throw new Error('demo repo is unreadable');

  say.section('About this demo');
  say.line(HARNESS, 'SYNTHETIC DEMO on a fictional repository. It is a demo, not evidence that V1 is released: Gate 0 (real Claude Code and arcStack) has NOT been run.');
  say.line(HARNESS, 'SIMULATED: the maker and checker role outputs (scripted through the bridge scriptedRunner) and the approvals by the fictional approver demo-owner.');
  say.line(HARNESS, 'OBSERVED by the real controller: git SHAs, worktrees, check processes and receipts, readiness, policy decisions, recovery, status, packet.');

  say.section('1. Orientation');
  // The plan gate needs a SIGNED approval record (N12), not the approval block in map.json: the harness signs one as the fictional owner.
  const stateDir = join(dir, 'state');
  const planApprovals = approveDemoPlan(map.value, stateDir, demoKeysDir(dir), clock);
  say.line(HARNESS, `plan approval: the harness signs the approval of plan revision ${map.value.revision} as the fictional approver ${DEMO_OWNER} (SIMULATED) and the run reads it back through the signed ledger; the approval block in map.json alone would admit nothing`);
  // Autonomous mode needs a current passing boundary receipt (WP5): the harness plays the owner who ran boundary-check on the scripted runner.
  const boundary = measureDemoRunner(policy.value.projectId, stateDir, demoKeysDir(dir), clock);
  say.line(HARNESS, 'boundary: autonomous mode needs a current passing boundary receipt, so the harness signs one for the scripted runner (SIMULATED: a test double was "measured"; this says nothing about any real runner, and Gate 4 is NOT met)');
  const planEvents = openRunStore(stateDir, clock);
  if (!planEvents.ok) throw new Error(planEvents.errors.join('; '));
  const logged = planEvents.value.read();
  if (!logged.ok) throw new Error(logged.errors.join('; '));
  const statusBefore = projectStatus({ map: map.value, policy: policy.value, events: logged.value, now: clock.now().toISOString(), boundary });
  const statusText = renderStatus(statusBefore);
  say.block(OBSERVED, 'status before the run (from the approved map and an empty run log):', statusText);

  say.section('2 and 3. Visible judgment, interrupted and resumed');
  say.line(HARNESS, 'the demo repo is fictional and generated in a temp dir; the maker and checker below are scripted (simulated), everything else is the real controller');
  say.line(HARNESS, 'mode autonomous: the gated export is skipped and queued as a decision for the owner (section 4)');

  // The child runs the real controller and is killed hard right after its first observed check receipt.
  const crashAt = 'check.receipt:CHK-identity';
  const child = spawnSync(process.execPath, [CHILD_PATH], {
    env: { ...process.env, NODE_NO_WARNINGS: '1', [CHILD_ENV]: JSON.stringify({ repoRoot: repo.root, stateDir, runId: RUN_ID, crashAt, planApprovals, boundary } satisfies ChildConfig) },
    encoding: 'utf8', windowsHide: true,
  });
  if (child.status !== 137) throw new Error(`the demo child did not die at ${crashAt}: status ${String(child.status)}\n${child.stdout}\n${child.stderr}`);
  say.line(OBSERVED, `child process hard-killed (exit ${child.status}) right after the receipt for ${crashAt.split(':')[1]}`);

  const opened = openRunStore(stateDir, clock);
  if (!opened.ok) throw new Error(opened.errors.join('; '));
  const store = opened.value;
  const readEvents = (): RunEvent[] => { const e = store.read(); if (!e.ok) throw new Error(e.errors.join('; ')); return e.value; };
  const statusNow = (): StatusModel => projectStatus({ map: map.value, policy: policy.value, events: readEvents(), now: clock.now().toISOString(), boundary });

  const eventsBefore = readEvents();
  const receiptsBefore = eventsBefore.filter((e) => e.type === 'check.receipt').map((e) => e.data as unknown as CheckReceipt);
  const statusBeforeResume = statusNow();
  const statusBeforeText = renderStatus(statusBeforeResume);
  const before = {
    readyClaim: statusBeforeResume.ready.claim as string,
    worktrees: worktreeCount(repo.root, workspaceDirFor(stateDir, RUN_ID, 1)),
    candidatesCaptured: eventsBefore.filter((e) => e.type === 'candidate.captured').length,
    receipts: states(receiptsBefore),
    checkerResults: eventsBefore.filter((e) => e.type === 'checker.result').length,
  };
  say.block(OBSERVED, 'status after the kill, before resume (not ready; nothing is claimed):', statusBeforeText);
  say.line(OBSERVED, `before resume: ${before.worktrees} worktree, ${before.candidatesCaptured} candidate captured, receipts ${JSON.stringify(before.receipts)}`);

  const runner = demoRunner({ makers: [makerWrites(authSources.good)], checkers: [checkerFinds(), checkerPasses()] });
  const deps: ControllerDeps = {
    repoRoot: repo.root, stateDir, store, policy: withExportDestination(policy.value, repo.root), map: map.value, runner, clock,
    mode: 'autonomous', ids: makeIdSource('resume'), planApprovals, boundary,
  };
  const resumed = await resumeRun(deps);
  const outcome = resumed.outcome;
  if (!outcome || !outcome.candidate) throw new Error(`resume did not finish the run: ${resumed.state} ${resumed.safeNextAction}`);
  const events = readEvents();

  const captured = events.filter((e) => e.type === 'candidate.captured');
  const firstHead = String(captured[0]?.data['head']);
  const finalHead = outcome.candidate.head;
  const allReceipts = events.filter((e) => e.type === 'check.receipt').map((e) => e.data as unknown as CheckReceipt);
  const checkerEvents = events.filter((e) => e.type === 'checker.result');
  const finding = (checkerEvents[0]?.data['findings'] as CheckerFinding[])[0]!;
  const statusAfter = statusNow();
  const statusAfterText = renderStatus(statusAfter);

  const capturesByAttempt: Record<number, number> = {};
  for (const e of captured) capturesByAttempt[e.attempt ?? 0] = (capturesByAttempt[e.attempt ?? 0] ?? 0) + 1;
  const keyCounts = new Map<string, number>();
  for (const e of events.filter((x) => x.type === 'effect.confirmed' || x.type === 'effect.intended')) {
    const k = `${e.type}:${e.idempotencyKey}`;
    keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
  }
  const lock = store.inspectWriterLock().state;
  const recovery: DemoResult['recovery'] = {
    childExitCode: child.status, crashedAt: crashAt, before, statusBeforeText, resumeState: resumed.state, statusAfterText,
    after: {
      capturesByAttempt,
      identityReceiptsOnFirstHead: allReceipts.filter((r) => r.checkId === 'CHK-identity' && r.candidateHead === firstHead).length,
      duplicateEffectKeys: [...keyCounts].filter(([, n]) => n > 1).map(([k]) => k),
      runStarted: events.filter((e) => e.type === 'run.started').length,
      runFinished: events.filter((e) => e.type === 'run.finished').length,
      worktreesForFirstAttempt: worktreeCount(repo.root, workspaceDirFor(stateDir, RUN_ID, 1)),
      worktreesForFinalAttempt: worktreeCount(repo.root, workspaceDirFor(stateDir, RUN_ID, outcome.attempts)),
      lock, readyClaim: statusAfter.ready.claim,
    },
  };
  say.line(OBSERVED, `resume: ${resumed.state}; the receipt seen before the kill was reused; captures per attempt ${JSON.stringify(capturesByAttempt)}; duplicate effect keys: ${recovery.after.duplicateEffectKeys.length}`);
  say.line(SIMULATED, `checker finding ${finding.id} on candidate ${firstHead.slice(0, 7)}: ${finding.summary}`);
  say.line(SIMULATED, `checker assertion: ${finding.assertion}`);
  say.line(SIMULATED, `checker reproduction: ${finding.reproduction}`);
  say.line(OBSERVED, `real receipts on candidate ${firstHead.slice(0, 7)}: ${JSON.stringify(states(allReceipts.filter((r) => r.candidateHead === firstHead)))} (the required checks did not catch the leak)`);

  const first = checkoutAt(repo.root, firstHead);
  const last = checkoutAt(repo.root, finalHead);
  let reproduction: { onFirst: Rerun; onFinal: Rerun };
  try {
    reproduction = { onFirst: rerun(first.dir, 'node', ['checks/denial-search.mjs']), onFinal: rerun(last.dir, 'node', ['checks/denial-search.mjs']) };
  } finally { first.cleanup(); last.cleanup(); }
  say.line(OBSERVED, `the finding's reproduction, re-run for real: exit ${reproduction.onFirst.exitCode} on ${firstHead.slice(0, 7)}, exit ${reproduction.onFinal.exitCode} on ${finalHead.slice(0, 7)}`);

  const judgment: DemoResult['judgment'] = {
    attempts: outcome.attempts, label: outcome.label, firstHead, finalHead,
    firstAttemptReceipts: states(allReceipts.filter((r) => r.candidateHead === firstHead)),
    finalReceipts: states(allReceipts.filter((r) => r.candidateHead === finalHead)),
    finalChecker: outcome.checkerResult?.verdict ?? 'none',
    finding,
    repairRequests: events.filter((e) => e.type === 'repair.requested').length,
    staleReceipts: staleReceipts(allReceipts, finalHead).stale.length,
    reproduction,
  };
  say.line(OBSERVED, `repair on a new candidate ${finalHead.slice(0, 7)} after ${outcome.attempts} attempts; ${judgment.staleReceipts} earlier receipts are now stale; label ${outcome.label}`);
  say.block(OBSERVED, 'status after resume:', statusAfterText);

  say.section('4. Portable understanding');
  // Leaving the private state dir is a gated external action. Without an approval nothing is written.
  const exportDir = join(repo.root, ...PROOF_DIR.split('/'));
  const withoutApproval = await exportSlicePacket(deps, outcome, { destination: exportDir, confirmManifest: () => true });
  const dirExistedBeforeApproval = existsSync(exportDir);
  say.line(OBSERVED, `export without an approval: ${withoutApproval.status}; destination exists: ${dirExistedBeforeApproval}`);
  const grantedAt = clock.now();
  const approval: Approval = {
    id: 'demo-approval-1', approver: DEMO_OWNER, action: 'export_packet', target: exportDir, scope: `slice:${outcome.sliceId}`,
    candidateHead: finalHead, planRevision: map.value.revision, runId: RUN_ID,
    grantedAt: grantedAt.toISOString(), expiresAt: new Date(grantedAt.getTime() + 3_600_000).toISOString(),
  };
  say.line(HARNESS, `AUTO-APPROVED by the demo harness acting as the stated fictional approver '${DEMO_OWNER}' (not a person; approves nothing real): export_packet to ${PROOF_DIR}, candidate ${finalHead.slice(0, 7)}, expires in 1h`);
  // The fictional owner's approval is recorded the way `arcfactory packet export --as` records a person's: a signed approval.granted
  // that settles the waiting item. Without it the controller's own "approval X was used" record would cite an unsigned approval and the
  // ledger would (correctly) flag it, which is a false alarm that only the demo harness could cause.
  const demoSigner = initDemoKey(stateDir, demoKeysDir(dir), clock).signer;
  const granted = { id: withoutApproval.status === 'waiting' ? withoutApproval.item.id : approval.id, approvalId: approval.id, action: approval.action, target: approval.target, candidateHead: finalHead, approval };
  store.append({ type: 'approval.granted', runId: RUN_ID, sliceId: outcome.sliceId, data: { ...granted, approvalMac: demoSigner.sign(approvalSignedPayload(granted)) } });
  let manifestShown: string[] = [];
  const exported = await exportSlicePacket(deps, outcome, {
    destination: exportDir, approval,
    confirmManifest: (manifest) => { manifestShown = manifest.files.map((f) => f.path); say.line(HARNESS, `manifest confirmation shown and auto-confirmed by the demo harness: ${manifestShown.join(', ')}; redactions: ${manifest.redactions.map((x) => `${x.kind} x${x.count}`).join(', ') || 'none'}`); return true; },
  });
  if (exported.status !== 'exported') throw new Error(`the demo export did not complete: ${JSON.stringify(exported)}`);
  say.line(OBSERVED, `proof packet written (${exported.files.length} files) to ${exported.directory}`);
  const packet = {
    exportWithoutApproval: withoutApproval.status as string, dirExistedBeforeApproval, approval, manifestShown,
    exportStatus: exported.status as string, directory: exported.directory,
  };

  say.section('4b. Teammate check from the repo and the packet alone');
  // The teammate sees only the repository and the packet. The private state is not an input to this function.
  const teammate = await verifyPacketFromRepoOnly(repo.root);
  say.line(OBSERVED, `teammate check (reads only the repo and the packet): decision "${teammate.decision}"`);
  say.line(OBSERVED, `teammate check: plan owner ${teammate.owner}; next owner ${teammate.nextOwner}; candidate ${teammate.candidate.head.slice(0, 7)} (base ${teammate.candidate.base.slice(0, 7)}); packet carries the SIMULATED DEMO DATA banner: ${teammate.banner}`);
  for (const gap of teammate.gaps) say.line(OBSERVED, `teammate check: recorded gap: ${gap}`);
  if (teammate.rerun) say.line(OBSERVED, `teammate check: re-ran ${teammate.rerun.checkId} (${[teammate.rerun.command, ...teammate.rerun.args].join(' ')}) in a fresh checkout: ${teammate.rerun.observedState}, packet recorded ${teammate.rerun.recordedState}; same: ${teammate.rerun.same}`);
  say.line(OBSERVED, `teammate check: next action: ${teammate.nextAction}`);
  say.section('5. Variant: the real configured test catches the leak');
  const real = await realCheckCatches(dir, clock);
  const realReceipts = real.receipts;
  const firstRealHead = String(real.events.find((e) => e.type === 'candidate.captured')?.data['head']);
  const failed = realReceipts.find((r) => r.state === 'fail')!;
  const realVariant: DemoResult['realCheckCatches'] = {
    attempts: real.outcome.attempts, label: real.outcome.label,
    firstReceipts: states(realReceipts.filter((r) => r.candidateHead === firstRealHead)),
    failedExitCode: failed.exitCode, failedExcerpt: failed.outputExcerpt,
    checkerResults: real.events.filter((e) => e.type === 'checker.result').length,
    repairFindingIds: real.events.filter((e) => e.type === 'repair.requested').flatMap((e) => (e.data['findings'] as CheckerFinding[]).map((f) => f.id)),
    finalReceipts: states(realReceipts.filter((r) => r.candidateHead === real.outcome.candidate?.head)),
  };
  say.line(OBSERVED, `check ${failed.checkId} on candidate ${firstRealHead.slice(0, 7)}: ${failed.state} (exit ${failed.exitCode}): ${failed.outputExcerpt.trim()}`);
  say.line(OBSERVED, `no checker was needed for that candidate; repair made a new candidate; final label ${real.outcome.label} after ${real.outcome.attempts} attempts`);

  say.section('6. Blocked cases are blocked, never green');
  const faulted = await testRunnerFault(dir, clock);
  const blockedReceipt = faulted.receipts.find((r) => r.state === 'blocked');
  say.line(OBSERVED, `test runner for CHK-tenant-denial is missing: receipt ${blockedReceipt?.checkId} is ${blockedReceipt?.state} (${blockedReceipt?.cause}); slice label ${faulted.outcome.label}; ready claim ${faulted.readyClaim}`);
  say.line(OBSERVED, `the proof packet for that candidate says ${faulted.packetStatus} and lists CHK-tenant-denial as blocked`);
  const malformed = await malformedRoleResult(dir, clock);
  say.line(OBSERVED, `a malformed role result is not read as prose: slice label ${malformed.outcome.label}, stop reason ${malformed.outcome.stopReason}, candidate ${malformed.outcome.candidate ? 'present' : 'none'}`);
  const blocked: DemoResult['blocked'] = {
    label: faulted.outcome.label, receipts: states(faulted.receipts), cause: blockedReceipt?.cause ?? 'none', readyClaim: faulted.readyClaim,
    checkerResults: faulted.events.filter((e) => e.type === 'checker.result').length, packetStatus: faulted.packetStatus, packetText: faulted.packetText,
    statusText: faulted.statusText,
    malformedRoleResult: { label: malformed.outcome.label, stopReason: malformed.outcome.stopReason ?? 'none', candidate: malformed.outcome.candidate },
  };

  say.section('7. Merge and deploy are never offered');
  const decisions: DemoResult['humanOnly']['decisions'] = [];
  let pauseReason = '';
  for (const action of ['merge', 'deploy']) {
    for (const mode of ['guided', 'autonomous'] as const) {
      for (const withApproval of [false, true]) {
        const request = { action, target: 'main', scope: `slice:${outcome.sliceId}`, candidateHead: finalHead, planRevision: map.value.revision };
        const exact: Approval = { ...approval, id: `demo-${action}-approval`, action, target: 'main' };
        const d = decideAction(request, {
          mode, approvals: withApproval ? [exact] : [], now: clock.now().toISOString(), runId: RUN_ID, candidateHead: finalHead,
          planRevision: map.value.revision, policyDefaults: { allowPush: false, allowDraftPr: false },
        });
        decisions.push({ action, mode, withApproval, decision: d.decision });
        if (d.decision === 'pause') pauseReason = d.reason;
      }
    }
  }
  say.line(OBSERVED, `policy decisions for merge and deploy, guided and autonomous, with and without an exact human approval: ${decisions.map((d) => d.decision).join(', ')} (never "allow")`);
  const finalStatus = statusNow();
  const offered = [...new Set(readEvents().filter((e) => e.type === 'approval.waiting').map((e) => String(e.data['action'])))];
  const offerSurfaces = [finalStatus.next.action, ...finalStatus.waiting.map((w) => w.text)];
  const humanOnly: DemoResult['humanOnly'] = {
    decisions, pauseReason, offeredActions: offered, mentionsOfferedMergeOrDeploy: offerSurfaces.some((t) => /merge|deploy/i.test(t)),
  };
  say.line(OBSERVED, `actions the controller ever asked an owner to approve: ${offered.join(', ')}; status offers merge or deploy: ${humanOnly.mentionsOfferedMergeOrDeploy}`);

  say.section('8. Gate path: a slice under src/auth/ needs an owner approval for the exact candidate');
  const gate = await gatePath(dir, clock);
  say.line(HARNESS, `gate path: the approvals below are SIMULATED: the harness acts as the stated fictional approver '${DEMO_OWNER}' (not a person; approves nothing real) and signs them with the demo's own approval key`);
  say.line(OBSERVED, `gate path: slice S5 changed ${gate.changedPaths.join(', ')}; the run stopped at ${gate.firstStop} with gate ${gate.openGates.join(', ')} open; ready claim ${gate.readyClaimAtGate}`);
  say.line(OBSERVED, `gate path: a signed approval by ${DEMO_OWNER} for ${gate.wrongHead.head.slice(0, 7)} (not the candidate ${gate.candidateHead.slice(0, 7)}) was refused: ${gate.wrongHead.errors.join('; ')}; after resume the run is still ${gate.wrongHead.stopReason} and the gate is ${gate.wrongHead.stillWaiting ? 'still waiting' : 'closed'}`);
  say.line(OBSERVED, `gate path: the signed approval for exactly ${gate.candidateHead.slice(0, 7)} plus resume gave ${gate.exact.resumedLabel} on ${gate.exact.finalHead.slice(0, 7)} (ready claim ${gate.exact.readyClaim}); the maker ran ${gate.makerCalls} time(s) and the checker ${gate.checkerCalls}; not accepted, not merged, not deployed`);

  // Secret scan over everything the demo generated for sharing: the packet files and the walkthrough itself.
  const secretLeaks: string[] = [];
  for (const f of readdirSync(exported.directory)) {
    if (readFileSync(join(exported.directory, f), 'utf8').includes(FIXTURE_SECRET)) secretLeaks.push(join(exported.directory, f));
  }
  if (say.lines.some((l) => l.includes(FIXTURE_SECRET))) secretLeaks.push('transcript');

  say.section('9. The factory floor, derived from this run');
  say.line(HARNESS, "the floor picture below is built from this demo's own run log and signed records, with no second store; its data are SIMULATED and the page says so");
  const floor = buildDemoFloor({
    dir, stateDir, keysDir: demoKeysDir(dir), policy: policy.value, map: map.value, boundary, clock, finalHead, logPath: join(stateDir, 'events.jsonl'),
  });
  say.line(OBSERVED, `floor snapshot written to ${floor.path}; open it in a browser, or run "arcfactory floor" in a real project`);
  for (const a of floor.assertions) say.line(CHECK, `${a.ok ? 'PASS' : 'FAIL'} ${a.id}: ${a.description} (${a.detail})`);

  const artifacts = [
    join(repo.root, 'docs', 'arcfactory', 'map.json'), join(repo.root, '.arcfactory', 'project.json'), join(stateDir, 'events.jsonl'),
    ...exported.files, floor.path,
  ];
  const evidence = { dir, repoDir: repo.root, transcript: say.lines, orientation: { statusText, statusBefore }, judgment, recovery, packet, teammate, realCheckCatches: realVariant, blocked, humanOnly, gatePath: gate, secretLeaks };
  const assertions = evaluateAssertions(evidence);
  say.section('Assertions');
  for (const a of assertions) say.line(CHECK, `${a.ok ? 'PASS' : 'FAIL'} ${a.id}: ${a.description} (${a.detail})`);
  return { ...evidence, ok: assertions.every((a) => a.ok) && floor.assertions.every((a) => a.ok), assertions, artifacts, floor };
}
