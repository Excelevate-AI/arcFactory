import { executeClean, isEmptyPlan, lockProblem, planClean } from '../../clean/index.ts';
import { sanitize } from '../../packet/index.ts';
import { parseOrUsage } from '../args.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject } from '../project.ts';

export const usage = [
  'usage: arcfactory clean [--yes]',
  '',
  'Removes THIS project\'s private run state, its maker and checker workspaces (and their git worktrees), its staged proof packets and its',
  'approval key. First it prints exactly what it will remove and what it keeps; it then needs a typed "yes" on a terminal or --yes.',
  'It refuses while a run holds the writer lock. It never touches the repository (docs/arcfactory, exported packets, .arcfactory) or another project.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { yes: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'clean');
  if (!ctx) return 1;
  const input = { repoRoot: ctx.repoRoot, stateDir: ctx.stateDir, exportDestinations: ctx.policy.exportDestinations };
  const plan = await planClean(input);
  const fail = (error: string, next: string, changed: 'no' | 'yes' | 'unknown' = 'no') => reportFailure(io, { error, stage: 'clean', workChanged: changed, next });
  if (plan.unsafe) return fail(`refusing to remove anything: ${plan.unsafe}`, 'Fix the state directory settings (XDG_STATE_HOME, LOCALAPPDATA) so private state lives outside the repository.');
  const locked = lockProblem(plan.lock);
  if (locked) return fail(locked, 'Wait for it to finish or cancel it, then run clean again.');
  if (isEmptyPlan(plan)) {
    io.stdout.write(`arcfactory clean: project ${sanitize(ctx.policy.projectId)}\nnothing to remove for this project: no private state, workspaces or approval key exist.\n`);
    return 0;
  }

  const lines = [`arcfactory clean: project ${sanitize(ctx.policy.projectId)}`, 'Will remove (this project only):'];
  if (plan.stateDir) lines.push(`  private run state: ${plan.stateDir}`);
  for (const d of plan.packets) lines.push(`  staged proof packets: ${d}`);
  if (plan.workspacesDir) lines.push(`  maker and checker workspaces: ${plan.workspacesDir}`);
  for (const w of plan.worktrees) lines.push(`  git worktree registered in this repository: ${w} (removed with git, then "git worktree prune")`);
  if (plan.keyFile) lines.push(`  approval key: ${plan.keyFile}`);
  if (plan.signingKeyDir) lines.push(`  Ed25519 signing key: ${plan.signingKeyDir}`);
  lines.push('NOT removed (owned by the repository or by other projects):', ...plan.kept.map((k) => `  ${sanitize(k)}`));

  const confirmed = await confirmAction(io, lines, { yes: p.values.yes === true, question: 'Remove these files?' });
  if (confirmed !== 'confirmed') {
    return fail('clean was not confirmed; nothing was removed',
      confirmed === 'no_terminal' ? 'Run it on a terminal and type "yes", or add --yes.' : 'Run the command again and type "yes" when you mean it.');
  }
  // A run may have started while the owner read the list.
  const again = lockProblem((await planClean(input)).lock);
  if (again) return fail(again, 'Wait for it to finish or cancel it, then run clean again.');
  const result = await executeClean(input, plan);
  io.stdout.write(`${result.removed.map((r) => `removed: ${sanitize(r)}`).join('\n')}\n`);
  if (result.errors.length > 0) return fail(`some files could not be removed: ${result.errors.join('; ')}`, 'Close any program using those files, then run clean again.', 'yes');
  return 0;
}
