import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../domain/digest.ts';
import { removeWorkspace } from '../workspace/index.ts';
import type { PendingEffect } from '../store/index.ts';
import type { Blocker, ReconciledEffect } from './types.ts';
import { worktreeFacts } from './worktree.ts';

export interface Reconciliation {
  entry: ReconciledEffect;
  blocker?: Blocker;
  /** The change to make for real. Absent for facts that need none; `inspectRun` never calls it. */
  apply?: () => Promise<void>;
}

export interface ReconcileContext {
  repoRoot: string;
  /** Writes `effect.confirmed`. Inspect passes a no-op: it never calls `apply`. */
  confirm: (key: string, data: Record<string, unknown>) => void;
  base: string | null;
}

/** Read the actual state behind one pending effect (AF-023). Reads only; any change is deferred in `apply`. */
export async function reconcileEffect(ctx: ReconcileContext, effect: PendingEffect): Promise<Reconciliation> {
  const key = effect.idempotencyKey;
  const entry = (action: ReconciledEffect['action'], detail: string): ReconciledEffect => ({ idempotencyKey: key, kind: effect.kind, target: effect.target, action, detail });
  if (effect.kind === 'workspace.create') {
    const base = String((effect.intent.data['data'] as { base?: unknown } | undefined)?.base ?? ctx.base ?? '');
    const facts = await worktreeFacts(ctx.repoRoot, effect.target, base);
    if (facts.exists && facts.registered && facts.descendsFromBase) {
      return {
        entry: entry('confirmed', `worktree ${effect.target} exists, is registered and sits on ${facts.head}`),
        apply: async () => { ctx.confirm(key, { reconciled: true, dir: effect.target, head: facts.head, base, observed: 'worktree present and registered' }); },
      };
    }
    if (facts.exists) {
      return {
        entry: entry('recreate', `${effect.target} exists but is ${facts.registered ? 'not on the frozen base' : 'not a registered worktree'}; removed so it can be created once more`),
        apply: async () => { await removeWorkspace({ repoRoot: ctx.repoRoot, dir: effect.target, base, branch: null }); },
      };
    }
    return {
      entry: entry('retry_safe', `no worktree exists at ${effect.target}; creating it again under the same key cannot duplicate anything`),
      apply: async () => { await removeWorkspace({ repoRoot: ctx.repoRoot, dir: effect.target, base, branch: null }); },
    };
  }
  if (effect.kind === 'packet.write' || effect.kind === 'packet.export') {
    const verdict = packetState(effect.target);
    if (verdict.whole) {
      return {
        entry: entry('confirmed', `${verdict.detail}; every file matches its manifest digest`),
        apply: async () => { ctx.confirm(key, { reconciled: true, directory: effect.target, files: verdict.files, observed: 'packet whole and matching its manifest' }); },
      };
    }
    if (effect.kind === 'packet.write') {
      return { entry: entry('rewrite', `${verdict.detail}; the private packet is regenerated from the run's records and written whole under the same key`) };
    }
    // An export leaves the private state dir under a human's approval: resume may not replay it on its own.
    return {
      entry: entry('blocked', `${verdict.detail}; the export destination may be partial`),
      blocker: {
        kind: 'effect_unknown', stage: 'export', workChanged: true, key,
        what: `packet export to ${effect.target} is incomplete (${verdict.detail})`,
        instruction: `Inspect ${effect.target}, then export the packet again for this candidate with the same approval; resume never re-exports on its own.`,
      },
    };
  }
  throw new Error(`unhandled effect kind ${effect.kind}`);
}

interface PacketState { whole: boolean; detail: string; files: number }

/** A packet is whole only when its manifest is readable and every file it lists is present with the listed digest. */
function packetState(dir: string): PacketState {
  let manifest: { files?: Array<{ path: string; digest: string; bytes: number }> };
  try { manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return { whole: false, detail: `manifest.json is missing or unreadable in ${dir}`, files: 0 }; }
  const listed = manifest.files ?? [];
  if (listed.length === 0) return { whole: false, detail: 'the manifest lists no files', files: 0 };
  for (const f of listed) {
    let body: Buffer;
    try { body = readFileSync(path.join(dir, f.path)); } catch { return { whole: false, detail: `${f.path} is missing from ${dir}`, files: listed.length }; }
    if (sha256Hex(body) !== f.digest || body.length !== f.bytes) return { whole: false, detail: `${f.path} does not match its manifest digest`, files: listed.length };
  }
  return { whole: true, detail: `packet in ${dir} is present`, files: listed.length + 1 };
}
