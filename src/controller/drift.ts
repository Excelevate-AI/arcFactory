import { gitRun } from '../workspace/index.ts';

/** The branch the base repo is on (null when detached). */
export async function currentBranch(repoRoot: string): Promise<string | null> {
  const r = await gitRun(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
}

/**
 * Remote-tracking refs that matter to one slice: the base branch on any remote and the slice's own PR branch.
 * Recorded at freeze and read again on resume (PRD 4D): if one moved, the slice may no longer rest on what was approved.
 */
export async function watchedRemoteRefs(repoRoot: string, branch: string | null, sliceId: string): Promise<Record<string, string>> {
  const r = await gitRun(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/']);
  const out: Record<string, string> = {};
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ') as [string, string];
    const short = ref.slice('refs/remotes/'.length); // origin/main
    const name = short.slice(short.indexOf('/') + 1); // main
    if (name === 'HEAD') continue;
    if ((branch !== null && name === branch) || name === `arcfactory/${sliceId}`) out[short] = sha;
  }
  return out;
}
