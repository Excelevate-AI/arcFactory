import { materializeHead, removeMaterialized, verifyMaterialized } from '../workspace/index.ts';
import type { Materialized } from '../workspace/index.ts';
import type { Candidate } from '../domain/types.ts';
import { workspaceDirFor } from './maker.ts';
import { boundary, stop } from './state.ts';
import type { RunState } from './state.ts';

/**
 * D1a/D1b: checks and the checker's read-only view observe exactly the committed bytes of the candidate head, never the
 * maker's worktree (ignored files, untracked files, clean/smudge filters, worktree config). The directory is a throwaway
 * export of the head, written beside the state dir, and its creation and removal are recorded as effects so recovery can
 * reconcile a leftover one.
 */
export interface PristineView {
  /** The head this directory holds. */
  readonly head: string;
  /** Materialize on first use. A failure stops the run (blocked) and returns null. */
  ensure(): Promise<string | null>;
  /** True while the directory is still exactly the head's committed bytes (HEAD unmoved, no file changed). */
  intact(): Promise<boolean>;
  release(): Promise<void>;
}

export function pristineDirFor(stateDir: string, runId: string, attempt: number): string {
  return `${workspaceDirFor(stateDir, runId, attempt)}-head`;
}

export function pristineView(st: RunState, attempt: number, candidate: Candidate): PristineView {
  const dir = pristineDirFor(st.deps.stateDir, st.runId, attempt);
  const key = `${st.runId}:${attempt}:${candidate.head.slice(0, 12)}:snapshot`;
  let made: Materialized | null = null;
  let failed = false;
  return {
    head: candidate.head,
    async ensure() {
      if (made) return made.dir;
      if (failed) return null;
      const intent = st.store.intend({ runId: st.runId, sliceId: st.input.sliceId, kind: 'snapshot.create', target: dir, idempotencyKey: key, data: { head: candidate.head, attempt } });
      if (!intent.ok) { failed = true; stop(st, 'blocked', intent.errors); return null; }
      await boundary(st, 'snapshot.intended', { key, dir });
      await removeMaterialized(st.deps.repoRoot, dir); // a leftover from a crashed attempt is never reused
      const m = await materializeHead({ repoRoot: st.deps.repoRoot, head: candidate.head, dir, stateDir: st.deps.stateDir });
      if (!m.ok) {
        failed = true;
        st.store.markUnknown(key, { error: m.errors.join('; ') });
        stop(st, 'blocked', [`the candidate head ${candidate.head.slice(0, 7)} could not be materialized for checking: ${m.errors.join('; ')}`]);
        return null;
      }
      await boundary(st, 'snapshot.created', { key, dir });
      st.store.confirm(key, { dir, head: candidate.head, files: m.value.files });
      made = m.value;
      return dir;
    },
    async intact() { return made !== null && await verifyMaterialized(made); },
    async release() {
      if (!made) return;
      const rkey = `${key}.remove`;
      const intent = st.store.intend({ runId: st.runId, sliceId: st.input.sliceId, kind: 'snapshot.remove', target: dir, idempotencyKey: rkey });
      if (!intent.ok) return;
      await boundary(st, 'snapshot.removing', { key: rkey, dir });
      // A cancelled run does not wait for a check it abandoned: on Windows that process can still hold the directory.
      // One attempt, then it is a leftover that resume or `clean` discards.
      const removed = await removeMaterialized(st.deps.repoRoot, dir, st.deps.signal?.aborted ? { attempts: 1 } : {});
      made = null;
      if (removed.ok) st.store.confirm(rkey, { dir });
      else st.store.markUnknown(rkey, { error: removed.errors.join('; ') });
    },
  };
}
