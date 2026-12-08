import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { initProject, POLICY_FILE } from '../../project/index.ts';
import { initApprovalKey } from '../../store/index.ts';
import type { KeyInitOutcome } from '../../store/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject } from '../project.ts';
import { requireRepo } from '../repo.ts';

export const usage = [
  'usage: arcfactory init [--project <id> --arcstack <version>] [--rotate-key]',
  '',
  'Creates .arcfactory/project.json and .arcfactory/README.md only where absent. Existing files are never overwritten.',
  '--project and --arcstack are needed only while .arcfactory/project.json does not exist yet.',
  '',
  'Also creates this project\'s approval key (the only command that does) and records its fingerprint, never the key, in the private run log.',
  'A key that already exists without that record is never adopted: another process may have made it. --rotate-key moves such a key aside',
  '(renamed, never deleted), creates a fresh recorded key, and approvals signed by the old key then read as unverifiable.',
].join('\n');

const keyLines = (o: Exclude<KeyInitOutcome, { kind: 'refused' }>): string[] => {
  if (o.kind === 'created') return [`approval key created by arcfactory: fingerprint ${o.fingerprint}, ${o.createdAt}`, `  key file: ${o.keyFile} (outside the repository; the key itself is never printed or logged)`];
  if (o.kind === 'unchanged') return [`approval key unchanged: fingerprint ${o.fingerprint} was created by arcfactory at ${o.createdAt}`];
  return [
    `approval key rotated: new fingerprint ${o.fingerprint}, ${o.createdAt}`,
    `  old key kept at ${o.movedTo}${o.previousFingerprint ? ` (fingerprint ${o.previousFingerprint})` : ' (it could not be read)'}; it was renamed, not deleted`,
    '  Approvals signed by the old key now read as unverifiable: status will list them as ignored, and anything they settled is waiting again.',
  ];
};

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { project: { type: 'string' }, arcstack: { type: 'string' }, 'rotate-key': { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const { project, arcstack } = p.values;
  const repoRoot = await requireRepo(io, 'init');
  if (!repoRoot) return 1;
  const lines: string[] = [];
  const haveRecipe = existsSync(join(repoRoot, ...POLICY_FILE.split('/')));
  if (!haveRecipe || project !== undefined || arcstack !== undefined) {
    if (!project) return usageError(io, '--project <id> is required until .arcfactory/project.json exists', usage);
    if (!arcstack) return usageError(io, '--arcstack <version> is required until .arcfactory/project.json exists', usage);
    const r = initProject(repoRoot, { projectId: project, arcstackVersion: arcstack });
    if (!r.ok) {
      return reportFailure(io, { error: `recipe not created: ${r.errors.join('; ')}`, stage: 'init', workChanged: 'no', next: 'Pass a pinned version such as --arcstack 1.2.3 and a non-empty --project id.' });
    }
    lines.push(...r.value.created.map((f) => `created: ${f}`), ...r.value.preserved.map((f) => `preserved: ${f} (already existed, left unchanged)`));
  }
  const ctx = await loadProject(io, 'init');
  if (!ctx) return 1;
  const key = initApprovalKey({ stateDir: ctx.stateDir, clock: io.clock, rotate: p.values['rotate-key'] === true });
  if (!key.ok) {
    return reportFailure(io, { error: `approval key not created: ${key.errors.join('; ')}`, stage: 'init', workChanged: lines.length > 0 ? 'yes' : 'no', next: 'Fix the problem above, then run "arcfactory init" again (an existing recipe is never overwritten).' });
  }
  if (key.value.kind === 'refused') {
    io.stdout.write(lines.length > 0 ? `${lines.join('\n')}\n` : '');
    const fp = key.value.fingerprint === null ? '' : ` (fingerprint ${key.value.fingerprint})`;
    return reportFailure(io, {
      error: `an approval key already exists${fp} and arcfactory did not create it: refusing to adopt it (${key.value.reason})`,
      stage: 'init', workChanged: lines.length > 0 ? 'yes' : 'no',
      next: 'Run "arcfactory init --rotate-key" to move that key aside (renamed, never deleted) and create a recorded one; approvals signed by the old key will then read as unverifiable.',
    });
  }
  lines.push(...keyLines(key.value));
  if (!haveRecipe) lines.push('', 'Next: add the checks you trust to .arcfactory/project.json, then run "arcfactory doctor".');
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
