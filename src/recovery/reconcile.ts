import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../domain/digest.ts';
import { removeWorkspace } from '../workspace/index.ts';
import type { PendingEffect } from '../store/index.ts';
import type { Blocker, ProbeAnswer, ProviderProbe, ReconciledEffect } from './types.ts';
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
  markUnknown: (key: string, data: Record<string, unknown>) => void;
  probe: ProviderProbe;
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
  if (effect.kind === 'workspace.remove') {
    // A local, idempotent removal: finish it, then record what is now true.
    const gone = await worktreeFacts(ctx.repoRoot, effect.target, ctx.base ?? '');
    const done = !gone.exists && !gone.registered;
    return {
      entry: entry(done ? 'confirmed' : 'retry_safe', done ? `${effect.target} is already gone` : `${effect.target} is still present; removing it again is safe and cannot duplicate anything`),
      apply: async () => {
        if (!done) await removeWorkspace({ repoRoot: ctx.repoRoot, dir: effect.target, base: ctx.base ?? '', branch: null });
        ctx.confirm(key, { reconciled: true, dir: effect.target, observed: 'worktree absent' });
      },
    };
  }
  if (effect.kind === 'snapshot.create' || effect.kind === 'snapshot.remove') {
    // A throwaway export of a candidate head that checks ran in. Never reused: whatever is left is deleted, and the run re-exports the head if it still needs it.
    const left = existsSync(effect.target);
    return {
      entry: entry(left ? 'recreate' : 'retry_safe', left
        ? `${effect.target} is a leftover export of a candidate head; it is deleted and exported again if still needed`
        : `no export exists at ${effect.target}; nothing to undo`),
      apply: async () => {
        await removeWorkspace({ repoRoot: ctx.repoRoot, dir: effect.target, base: '', branch: null });
        if (existsSync(effect.target)) ctx.markUnknown(key, { reconciled: false, reason: `could not delete ${effect.target}` });
        else ctx.confirm(key, { reconciled: true, dir: effect.target, observed: 'discarded' });
      },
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
  // push, pr.open and anything this module does not understand: only the provider can say what happened.
  const answer = await ask(ctx.probe, effect);
  if (answer === 'present') {
    return {
      entry: entry('confirmed', 'the provider reports the effect is in place'),
      apply: async () => { ctx.confirm(key, { reconciled: true, observed: 'provider readback: ref present' }); },
    };
  }
  if (answer === 'absent') {
    return { entry: entry('retry_safe', 'the provider reports the effect never happened; repeating it under the same key cannot duplicate anything') };
  }
  const instruction = reconcileText(effect);
  return {
    entry: entry('blocked', 'the provider cannot say whether this effect happened; it is marked unknown and never replayed'),
    apply: async () => { ctx.markUnknown(key, { reconciled: false, reason: 'no provider readback available', instruction }); },
    blocker: {
      kind: 'effect_unknown', stage: effect.kind, workChanged: true, key,
      what: `${effect.kind} on ${effect.target} was intended but its outcome is unknown`, instruction,
    },
  };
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

async function ask(probe: ProviderProbe, effect: PendingEffect): Promise<ProbeAnswer> {
  try {
    if (effect.kind === 'push') return await probe.pushedRef(effect.target);
    if (effect.kind === 'pr.open') return await probe.prExists(effect.idempotencyKey);
  } catch { /* a probe that errors has not answered */ }
  return 'unknown';
}

/** The one safe action for an effect nobody can read back. Resume repeats nothing on its own. */
function reconcileText(effect: PendingEffect): string {
  const key = effect.idempotencyKey;
  if (effect.kind === 'push') {
    return `Verify on the remote whether ${effect.target} was pushed (git ls-remote origin ${effect.target}). If it is there, run "arcfactory resume" again with a provider probe that can read it back; if it is not, nothing was pushed. Resume never repeats a push (effect key ${key}).`;
  }
  if (effect.kind === 'pr.open') {
    return `Verify on the provider whether a pull request for ${effect.target} exists. If it does, run "arcfactory resume" again with a provider probe that can read it back; if it does not, nothing was opened. Resume never opens a pull request again on its own (effect key ${key}).`;
  }
  return `Verify by hand whether ${effect.kind} on ${effect.target} happened. Resume cannot read this kind of effect back, so it never repeats it (effect key ${key}).`;
}
