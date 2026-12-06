import { initProject } from '../../project/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { requireRepo } from '../repo.ts';

export const usage = 'usage: arcfactory init --project <id> --arcstack <version>\n\nCreates .arcfactory/project.json and .arcfactory/README.md only where absent. Existing files are never overwritten.';

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { project: { type: 'string' }, arcstack: { type: 'string' } }, io, usage);
  if (typeof p === 'number') return p;
  const { project, arcstack } = p.values;
  if (!project) return usageError(io, '--project <id> is required', usage);
  if (!arcstack) return usageError(io, '--arcstack <version> is required', usage);
  const repoRoot = await requireRepo(io, 'init');
  if (!repoRoot) return 1;
  const r = initProject(repoRoot, { projectId: project, arcstackVersion: arcstack });
  if (!r.ok) {
    return reportFailure(io, { error: `recipe not created: ${r.errors.join('; ')}`, stage: 'init', workChanged: 'no', next: 'Pass a pinned version such as --arcstack 1.2.3 and a non-empty --project id.' });
  }
  const lines = [...r.value.created.map((f) => `created: ${f}`), ...r.value.preserved.map((f) => `preserved: ${f} (already existed, left unchanged)`)];
  lines.push('', 'Next: add the checks you trust to .arcfactory/project.json, then run "arcfactory doctor".');
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
