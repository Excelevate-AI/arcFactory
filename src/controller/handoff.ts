import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPacket, exportPacket, fiveLineReport, renderJson, sealOf, verifySources } from '../packet/index.ts';
import type { PacketJudgeInput, PacketRequirementsInput, SourceRef } from '../packet/index.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import { isSimulated } from '../bridge/index.ts';
import { sha256Hex } from '../domain/digest.ts';
import type { CheckReceipt } from '../domain/types.ts';
import { boundary, emit, notReady } from './state.ts';
import type { RunState } from './state.ts';

/**
 * N7: how a guard-flagged candidate's review is described. The digest is an acknowledgement; verified excerpts of the candidate's own
 * diff plus the reported canary show the checker read the change; neither makes the change safe. The path of the canary is never named.
 */
function guardReviewLine(st: RunState, checker: RunState['checkerResult']): string {
  const paths = st.reviewPaths.length > 0 ? st.reviewPaths : st.guard.paths;
  const where = `Guard review of ${paths.length > 0 ? paths.join(', ') : 'the flagged change'}`;
  const gr = checker?.guardReview;
  const outcome = gr && gr.problems.length === 0
    ? "checker's excerpts verified against the candidate's diff for every flagged path and its canary reported"
    : `checker evidence NOT verified${gr ? ` (${gr.problems.length} problem${gr.problems.length === 1 ? '' : 's'}: see the reasons)` : ' (no checker result for this candidate)'}`;
  return `${where}: ${outcome}. The guard-review digest is only an acknowledgement; excerpts plus the canary show the checker read the change. A checker is advisory, not a boundary: the owner's own review and the human security_review gate remain the control.`;
}

export const MAP_FILE = 'docs/arcfactory/map.json';

/** Digest of the plan file as it stood at admission, so a later change is visible as STALE. */
export function mapFileDigest(repoRoot: string): string | null {
  const p = join(repoRoot, ...MAP_FILE.split('/'));
  return existsSync(p) ? sha256Hex(readFileSync(p)) : null;
}

/**
 * AF-029/034: the packet is a projection of validated records. Sources are verified first; a stale or missing one
 * makes the packet say so. Staged privately under the state dir; leaving the machine is a separate gated step.
 */
/** The packet's view of requirements evidence: quoted only when approved, otherwise the packet says NOT APPROVED. */
function packetRequirements(e: RequirementsEvidence): PacketRequirementsInput {
  if (e.state !== 'approved') return { approved: false, reason: e.state };
  return {
    approved: true, path: e.path, digest: e.digest, approver: e.approval.approver, approvalId: e.approval.approvalId, at: e.approval.at, seq: e.approval.seq,
    requirements: e.content.requirements.map((r) => ({ id: r.id, kind: r.kind, text: r.text })),
  };
}

/**
 * The packet's view of the slice's judge checks: the state readiness reached for each (so a pass is shown only when its receipt is bound to the approved suite
 * and image), the requirement ids, and the coarse reason. Nothing from a test. Absent when the slice has no judge check.
 */
function packetJudge(st: RunState, receipts: CheckReceipt[]): PacketJudgeInput | undefined {
  const defs = st.frozen!.checks.filter((c) => c.kind === 'judge' && c.judge !== undefined && st.frozen!.slice.checkIds.includes(c.id));
  if (defs.length === 0) return undefined;
  return {
    checks: defs.map((def) => {
      const ready = st.readiness?.checkStates[def.id];
      const mine = receipts.filter((r) => r.checkId === def.id && r.judge !== undefined).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const latest = mine.at(-1);
      const b = latest?.judge;
      const state = ready === 'pass' ? 'pass' : ready === 'fail' ? 'fail' : ready === 'blocked' ? 'could_not_check' : ready === 'stale' ? 'STALE' : 'not_run';
      const ev = st.deps.judgeSuites?.[def.judge!.suiteId];
      return {
        checkId: def.id, suiteId: def.judge!.suiteId, suiteDigest: b?.suiteDigest || null, imageId: b?.imageId || null, state,
        requirements: b?.requirements ?? (ev && ev.state !== 'unreadable' ? ev.requirements : []),
        reasonCode: b?.reasonCode ?? null, unmet: b?.unmet ?? [],
      };
    }),
  };
}

export async function stagePacket(st: RunState): Promise<void> {
  const { deps } = st;
  const candidate = st.candidate;
  const frozen = st.frozen;
  if (!candidate || !frozen) return;
  const now = deps.clock.now();
  const at = now.toISOString();
  const head7 = candidate.head.slice(0, 7);
  const receipts: CheckReceipt[] = st.receipts.filter((r) => r.candidateHead === candidate.head);
  const checker = st.checkerResult?.candidateHead === candidate.head ? st.checkerResult : null;
  const readiness = st.readiness ?? notReady([...st.reasons]);
  const simulated = isSimulated(deps.runner);

  const sources: SourceRef[] = [{ kind: 'git', ref: candidate.head, checkedAt: at }];
  if (st.mapDigest) sources.push({ kind: 'map', ref: MAP_FILE, digest: st.mapDigest, checkedAt: at });
  for (const r of receipts) sources.push({ kind: 'receipt', ref: r.id, checkedAt: at });
  if (checker) sources.push({ kind: 'checker', ref: `checker-result-${head7}`, checkedAt: at });
  // ADR-004: the receipt (when there is one) is cited by its event sequence number in the project log, like the other recorded facts.
  const evidence = deps.boundary;
  if (evidence?.verified) sources.push({ kind: 'event', ref: `boundary.receipt event ${evidence.seq}`, checkedAt: at });
  // Requirements ledger: only approved evidence is quoted, and it is cited by the approval event's sequence number in the project log.
  const req = deps.map.requirements ? deps.requirements : undefined;
  if (req?.state === 'approved') sources.push({ kind: 'event', ref: `requirements.approved event ${req.approval.seq}`, checkedAt: at });
  const sourceCheck = verifySources(sources, { repoRoot: deps.repoRoot, now });

  const knownGaps: string[] = [];
  if (!st.mapDigest) knownGaps.push(`plan map file ${MAP_FILE} is not in the repository, so plan claims are unverified`);
  for (const id of frozen.slice.checkIds) {
    if (!receipts.some((r) => r.checkId === id)) knownGaps.push(`check ${id} has no receipt on this candidate`);
  }
  for (const c of frozen.checks.filter((c) => !c.required)) knownGaps.push(`check ${c.id} is optional and was not run`);
  for (const w of st.guard.weakened) knownGaps.push(`possible weakened test: ${w}`);
  if (st.guard.flagged) knownGaps.push(guardReviewLine(st, checker));
  for (const w of st.waiting) knownGaps.push(`waiting for owner: ${w.summary}`);

  const reproduction = [
    `git diff ${candidate.base} ${candidate.head}`,
    ...frozen.checks.filter((c) => c.required).map((c) => (c.kind === 'judge'
      ? `(check ${c.id}: hidden judge suite ${c.judge?.suiteId ?? '?'}; it is held outside the repository and cannot be reproduced from it)`
      : `${[c.command, ...c.args].join(' ')}   (check ${c.id}, run in a checkout of ${head7})`)),
  ];
  // Checks that did not run at all on this candidate: named in the packet's "Not checked" list (a judge check that ran and could not check has a receipt and is listed from it).
  const unrunChecks = frozen.checks
    .filter((c) => (frozen.slice.checkIds.includes(c.id) || !c.required) && !receipts.some((r) => r.checkId === c.id))
    .map((c) => ({ checkId: c.id, why: c.required ? 'a required check of this slice has no receipt on this candidate' : 'optional check; it was not run' }));
  const pendingApprovals = st.waiting.filter((w) => w.kind === 'approval').map((w) => ({ action: w.action, target: w.target }));

  const judgeInput = packetJudge(st, receipts);
  const packet = buildPacket({
    map: deps.map, slice: frozen.slice, policy: deps.policy, candidate, receipts, checkerResult: checker,
    readiness: { state: readiness.state, reasons: readiness.reasons }, pendingApprovals, knownGaps, generatedAt: at, sources,
    sourceCheck, simulated, reproduction, unrunChecks,
    ...(evidence ? { boundary: evidence } : {}),
    ...(req ? { requirements: packetRequirements(req) } : {}),
    ...(judgeInput ? { judge: judgeInput } : {}),
  });
  st.fiveLineReport = fiveLineReport({
    slice: frozen.slice, candidate, receipts, checkerResult: checker, readiness: { state: packet.json.status, reasons: packet.json.reasons },
    pendingApprovals, assumptions: st.assumptions, simulated,
  });

  const root = join(deps.stateDir, 'packets');
  // The packet is an external write (a directory of files): intended first, confirmed only once it is whole.
  const target = join(root, `${frozen.slice.id}-${head7}`);
  const key = `${st.runId}:packet.write:${head7}`;
  const intent = st.store.intend({ runId: st.runId, sliceId: frozen.slice.id, kind: 'packet.write', target, idempotencyKey: key, data: { head: candidate.head } });
  if (!intent.ok) { st.reasons.push(`proof packet could not be recorded: ${intent.errors.join('; ')}`); return; }
  // `seal` digests the text of the files at `dir`, so export can tell a staged packet from an edited one (N13; see packet/seal.ts).
  const generated = (dir: string, files: string[], seal: { packetDigest: string; readinessDigest: string }) => {
    st.packet = { dir, files };
    emit(st, 'packet.generated', { dir, status: packet.json.status, head: candidate.head, files: packet.manifest.files, ...seal }, { attempt: candidate.attempt });
  };
  if (intent.value.alreadyConfirmed) {
    // A previous process finished (and recovery confirmed) this exact packet: reuse it instead of writing it twice.
    const names = ['proof-packet.md', 'proof-packet.json', 'manifest.json'];
    const recorded = st.store.readRun(st.runId);
    const announced = recorded.ok && recorded.value.some((e) => e.type === 'packet.generated' && e.data['head'] === candidate.head);
    if (announced) st.packet = { dir: target, files: names.map((n) => join(target, n)) };
    else {
      // Crash between writing and announcing: the controller itself wrote these files moments ago, so seal what is on disk now.
      try {
        const mdText = readFileSync(join(target, 'proof-packet.md'), 'utf8');
        const jsText = readFileSync(join(target, 'proof-packet.json'), 'utf8');
        generated(target, names.map((n) => join(target, n)), sealOf(mdText, jsText, JSON.parse(jsText)));
      } catch (e) { st.reasons.push(`proof packet could not be re-read to record it: ${(e as Error).message}`); }
    }
    return;
  }
  const staged = await exportPacket(packet, {
    destination: root, approvedDestinations: [root], projectId: deps.map.projectId,
    confirmManifest: async () => { await boundary(st, 'packet.writing', { dir: target }); return true; },
  });
  if (!staged.ok) {
    st.store.markUnknown(key, { error: staged.errors.join('; ') });
    st.reasons.push(`proof packet could not be staged: ${staged.errors.join('; ')}`);
    return;
  }
  await boundary(st, 'packet.written', { dir: staged.value.directory });
  generated(staged.value.directory, staged.value.files, sealOf(packet.markdown, renderJson(packet.json), packet.json));
  st.store.confirm(key, { directory: staged.value.directory, files: staged.value.files.length });
}
