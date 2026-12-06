import { currentBranch, watchedRemoteRefs } from '../controller/index.ts';
import { gitRun } from '../workspace/index.ts';
import type { Progress } from './progress.ts';
import type { Blocker } from './types.ts';

const short = (sha: string): string => sha.slice(0, 7);

/** PRD 4D: has the world the slice was frozen against changed in a way that matters? Reads only. */
export async function detectDrift(repoRoot: string, progress: Progress): Promise<Blocker[]> {
  const frozen = progress.frozen;
  if (!frozen) return [];
  const blockers: Blocker[] = [];
  const slice = progress.sliceId;
  const branch = await currentBranch(repoRoot);
  const onBranch = branch ?? 'HEAD';

  const head = (await gitRun(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
  const ancestor = await gitRun(repoRoot, ['merge-base', '--is-ancestor', frozen.base, 'HEAD']);
  if (ancestor.code !== 0) {
    blockers.push({
      kind: 'drift', stage: 'base', workChanged: false, key: 'drift:base',
      what: `base ${short(frozen.base)} frozen for slice ${slice} is no longer an ancestor of ${onBranch} (now ${short(head)}); the repository history was rewritten after the run started`,
      instruction: `Restore ${short(frozen.base)} on ${onBranch}, or abandon this run and start slice ${slice} again from the current HEAD with "arcfactory run ${slice}". Resume will not continue on a base that no longer exists in the branch.`,
    });
  }

  if (frozen.remoteRefs) {
    const now = await watchedRemoteRefs(repoRoot, frozen.branch, slice);
    for (const ref of new Set([...Object.keys(frozen.remoteRefs), ...Object.keys(now)])) {
      const was = frozen.remoteRefs[ref];
      const is = now[ref];
      if (was === is) continue;
      blockers.push({
        kind: 'drift', stage: 'remote', workChanged: false, key: `drift:${ref}`,
        what: was && is ? `remote ref ${ref} moved from ${short(was)} to ${short(is)} after slice ${slice} was frozen`
          : is ? `remote ref ${ref} appeared (${short(is)}) after slice ${slice} was frozen` : `remote ref ${ref} (${short(was!)}) disappeared after slice ${slice} was frozen`,
        instruction: `Review what changed on ${ref}, merge it into ${frozen.branch ?? 'the base branch'} or accept it, then start slice ${slice} again with "arcfactory run ${slice}". Resume will not continue while the frozen base and ${ref} disagree.`,
      });
    }
  }
  return blockers;
}
