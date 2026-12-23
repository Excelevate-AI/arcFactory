import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportPacket, verifyStagedPacket } from '../packet/index.ts';
import type { ExportOptions as ExportPacketOptions } from '../packet/index.ts';
import type { Manifest, Packet } from '../packet/index.ts';
import { decideAction, verifyApproval } from '../policy/index.ts';
import type { ActionRequest } from '../policy/index.ts';
import { openRunStore } from '../store/index.ts';
import type { Approval } from '../domain/types.ts';
import { randomIdSource } from './ids.ts';
import type { ControllerDeps, DecisionItem, RunOutcome } from './types.ts';

export interface ExportRequest {
  destination: string;
  approval?: Approval;
  /** Shown the manifest and the exact output directory before anything is written. */
  confirmManifest: (manifest: Manifest, destination: string) => boolean | Promise<boolean>;
  /** Passed to the packet export: returns a signed attestation to write beside the packet, or null for none. */
  attest?: ExportPacketOptions['attest'];
}

export type ExportOutcome =
  | { status: 'exported'; directory: string; files: string[] }
  | { status: 'waiting'; item: DecisionItem }
  | { status: 'refused'; reasons: string[] };

function loadStaged(outcome: RunOutcome): (Packet & { jsonText: string }) | string {
  if (!outcome.packet || !outcome.candidate) return 'this run has no staged packet to export';
  try {
    const dir = outcome.packet.dir;
    const jsonText = readFileSync(join(dir, 'proof-packet.json'), 'utf8');
    return {
      markdown: readFileSync(join(dir, 'proof-packet.md'), 'utf8'),
      json: JSON.parse(jsonText),
      jsonText,
      manifest: JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')),
    };
  } catch (e) {
    return `the staged packet is unreadable: ${(e as Error).message}`;
  }
}

/**
 * Leaving the private state dir is an external action (AF-026/033): it goes through decideAction, needs an exact
 * approval, shows the manifest first, and records its effect (intent after the owner confirms, just before writing).
 */
export async function exportSlicePacket(deps: ControllerDeps, outcome: RunOutcome, req: ExportRequest): Promise<ExportOutcome> {
  const packet = loadStaged(outcome);
  if (typeof packet === 'string') return { status: 'refused', reasons: [packet] };
  const candidate = outcome.candidate!;

  let store = deps.store;
  if (!store) {
    const opened = openRunStore(deps.stateDir, deps.clock);
    if (!opened.ok) return { status: 'refused', reasons: opened.errors };
    store = opened.value;
  }
  const lock = store.acquireWriterLock({ runId: outcome.runId, owner: 'controller-export' });
  if (!lock.ok) return { status: 'refused', reasons: lock.errors };
  const ids = deps.ids ?? randomIdSource;
  // N13: the staged files are only as good as the record of what the controller generated. Re-verify against the digest the run log
  // holds (and the sources the packet rests on) before asking anyone for anything; an edited packet is refused, never exported.
  const log = store.readRun(outcome.runId);
  const generated = log.ok ? [...log.value].reverse().find((e) => e.type === 'packet.generated' && e.data['dir'] === outcome.packet!.dir && e.data['head'] === candidate.head) : undefined;
  const sealed = verifyStagedPacket(
    { markdownText: packet.markdown, jsonText: packet.jsonText, json: packet.json }, generated ? generated.data : null, { repoRoot: deps.repoRoot, now: deps.clock.now() },
  );
  if (!sealed.ok) { lock.value.release(); return { status: 'refused', reasons: sealed.errors }; }
  const emit = (type: 'approval.waiting' | 'approval.granted' | 'approval.refused' | 'packet.exported', data: Record<string, unknown>) =>
    store!.append({ type, runId: outcome.runId, sliceId: outcome.sliceId, data });

  try {
    const request: ActionRequest = {
      action: 'export_packet', target: req.destination, scope: `slice:${outcome.sliceId}`, candidateHead: candidate.head, planRevision: deps.map.revision,
    };
    const ctx = {
      mode: deps.mode, approvals: req.approval ? [req.approval] : [], now: deps.clock.now().toISOString(), runId: outcome.runId,
      candidateHead: candidate.head, planRevision: deps.map.revision,
      policyDefaults: { allowPush: deps.policy.allowPush, allowDraftPr: deps.policy.allowDraftPr },
      ...(deps.isAuthentic ? { isAuthentic: deps.isAuthentic } : {}),
    };
    const d = decideAction(request, ctx);
    const id = ids.next('decision');
    if (d.decision === 'refuse') {
      emit('approval.refused', { id, action: request.action, target: request.target, reason: d.reason });
      return { status: 'refused', reasons: [d.reason] };
    }
    if (d.decision === 'pause') {
      const ask = d.approvalCandidate!;
      const item: DecisionItem = {
        id, kind: 'approval', action: ask.action, target: ask.target, scope: ask.scope, runId: outcome.runId, sliceId: outcome.sliceId,
        candidateHead: candidate.head, planRevision: deps.map.revision, humanOnly: ask.humanOnly, summary: ask.summary, reason: d.reason,
      };
      emit('approval.waiting', { id, action: item.action, target: item.target, owner: deps.map.slices.find((s) => s.id === outcome.sliceId)?.owner, scope: item.scope, candidateHead: candidate.head, mode: deps.mode, reason: d.reason });
      deps.onDecisionQueued?.(item);
      return { status: 'waiting', item };
    }
    const approval = ctx.approvals.find((a) => verifyApproval(a, request, ctx).ok);
    emit('approval.granted', { id, action: request.action, target: request.target, ...(approval ? { approvalId: approval.id } : {}), candidateHead: candidate.head });

    const key = `${outcome.runId}:export:${candidate.head.slice(0, 7)}:${req.destination}`;
    let intended = false;
    const exported = await exportPacket(packet, {
      destination: req.destination, approvedDestinations: deps.policy.exportDestinations, projectId: deps.map.projectId,
      ...(approval ? { approval } : {}),
      ...(req.attest ? { attest: req.attest } : {}),
      confirmManifest: async (manifest, shown) => {
        if (!(await req.confirmManifest(manifest, shown))) return false;
        const i = store!.intend({ runId: outcome.runId, sliceId: outcome.sliceId, kind: 'packet.export', target: shown, idempotencyKey: key, data: { head: candidate.head } });
        intended = i.ok;
        return i.ok;
      },
    });
    if (!exported.ok) {
      if (intended) store.markUnknown(key, { error: exported.errors.join('; ') });
      return { status: 'refused', reasons: exported.errors };
    }
    store.confirm(key, { directory: exported.value.directory });
    emit('packet.exported', { directory: exported.value.directory, head: candidate.head, files: exported.value.files.length });
    return { status: 'exported', directory: exported.value.directory, files: exported.value.files };
  } finally {
    lock.value.release();
  }
}
