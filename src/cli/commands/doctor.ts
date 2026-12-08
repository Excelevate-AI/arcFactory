import { runDoctor } from '../../doctor/index.ts';
import type { DoctorReport } from '../../doctor/index.ts';
import { projectStateDir } from '../../store/index.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { findRepoRoot } from '../repo.ts';

export const usage = 'usage: arcfactory doctor [--json]\n\nChecks Claude Code, arcStack, Git, local state and project checks. Makes no model or network call.\nExit 0 when ready or warnings only, 1 when something is blocked.';

function render(report: DoctorReport): string {
  const out = ['ARCFACTORY DOCTOR', ''];
  for (const i of report.items) {
    out.push(`[${i.status}] ${i.id}: ${i.message}`);
    if (i.repair) out.push(`  repair: ${i.repair}`);
  }
  out.push('', `Can plan: ${report.canPlan ? 'yes' : 'no'}`, `Can invoke arcStack: ${report.canInvokeArcstack ? 'yes' : 'no'}`, `Can admit maker: ${report.canAdmitMaker ? 'yes' : 'no'}`);
  return `${out.join('\n')}\n`;
}

export async function run(args: string[], io: Io): Promise<number> {
  const repoRoot = (await findRepoRoot(io)) ?? io.cwd;
  const report = await runDoctor({
    repoRoot, env: io.env, platform: io.platform, clock: io.clock, runnerInjected: io.runner !== undefined, ...(io.probes ? { probes: io.probes } : {}),
    stateDirResolver: ({ projectId, repoRoot: root }) => projectStateDir({ projectId, repoRoot: root, env: io.env, platform: io.platform }),
  });
  io.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : render(report));
  const blocked = report.items.find((i) => i.status === 'blocked');
  if (!blocked) return 0;
  return reportFailure(io, {
    error: `doctor found a blocked prerequisite: ${blocked.id}`, stage: 'doctor', workChanged: 'no',
    next: blocked.repair ?? blocked.message,
  });
}
