import { rmSync } from 'node:fs';
import path from 'node:path';
import type { NewEvent } from '../store/index.ts';
import { gitRun } from '../workspace/index.ts';
import type { GitOutput } from '../workspace/index.ts';
import type { Progress } from './progress.ts';
import { worktreeFacts } from './worktree.ts';

export interface CandidateWork {
  /** `partial`: the maker died mid-work. `changed`: the worktree no longer holds the captured candidate. */
  kind: 'partial' | 'changed';
  head: string | null;
  apply(): Promise<{ preserved: boolean; invalidated: boolean }>;
}

export interface CandidateContext {
  repoRoot: string;
  dir: string;
  runId: string;
  sliceId: string;
  progress: Progress;
  append: (event: NewEvent) => void;
}

const must = async (cwd: string, args: string[], env?: Record<string, string>): Promise<GitOutput> => {
  const r = await gitRun(cwd, args, env);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return r;
};

/**
 * Keep everything the worktree holds beyond the base (commits and uncommitted files) on a private ref in the base
 * repo, without touching the worktree or its index. Returns the ref, or null when there is nothing to keep.
 */
async function preservePartial(repoRoot: string, dir: string, runId: string, base: string): Promise<string | null> {
  const gitDir = (await must(dir, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  const index = path.join(gitDir, 'arcfactory-partial.index');
  const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'arcFactory', GIT_AUTHOR_EMAIL: 'arcfactory@localhost', GIT_COMMITTER_NAME: 'arcFactory', GIT_COMMITTER_EMAIL: 'arcfactory@localhost' };
  try {
    await must(dir, ['read-tree', 'HEAD'], env);
    await must(dir, ['add', '-A'], env);
    const tree = (await must(dir, ['write-tree'], env)).stdout.trim();
    const head = (await must(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const headTree = (await must(dir, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
    const baseTree = (await must(dir, ['rev-parse', `${base}^{tree}`])).stdout.trim();
    if (tree === baseTree) return null;
    const commit = tree === headTree ? head : (await must(dir, ['commit-tree', tree, '-p', head, '-m', `arcFactory: partial work preserved for ${runId}`], env)).stdout.trim();
    const existing = (await must(repoRoot, ['for-each-ref', '--format=%(refname)', `refs/arcfactory/${runId}/`])).stdout.split('\n').filter(Boolean);
    const ref = `refs/arcfactory/${runId}/partial-${existing.length + 1}`;
    await must(repoRoot, ['update-ref', ref, commit]);
    return ref;
  } finally {
    rmSync(index, { force: true });
  }
}

/** Decide, from the worktree as it is, whether a dead run left partial or changed work behind. Reads only. */
export async function planCandidateWork(ctx: CandidateContext): Promise<CandidateWork | null> {
  const { progress } = ctx;
  if (!progress.frozen) return null;
  const base = progress.frozen.base;
  const facts = await worktreeFacts(ctx.repoRoot, ctx.dir, base);
  if (!facts.exists || !facts.registered || !facts.descendsFromBase) return null;

  if (progress.candidate) {
    const exact = facts.head === progress.candidate.head && !facts.dirty;
    if (exact) return null;
    const head = progress.candidate.head;
    return {
      kind: 'changed', head,
      async apply() {
        const ref = await preservePartial(ctx.repoRoot, ctx.dir, ctx.runId, base);
        ctx.append({
          type: 'candidate.invalidated', runId: ctx.runId, sliceId: ctx.sliceId, attempt: progress.attempt,
          data: { head, reason: 'worktree_changed_since_capture', ...(ref ? { preservedAs: ref } : {}) },
        });
        return { preserved: ref !== null, invalidated: true };
      },
    };
  }
  if (progress.maker) return null; // the maker finished: whatever the worktree holds is its result, captured next
  if (facts.head === base && !facts.dirty) return null;
  return {
    kind: 'partial', head: facts.head,
    async apply() {
      const ref = await preservePartial(ctx.repoRoot, ctx.dir, ctx.runId, base);
      await must(ctx.dir, ['reset', '--hard', base]);
      await must(ctx.dir, ['clean', '-fdx']);
      return { preserved: ref !== null, invalidated: false };
    },
  };
}
