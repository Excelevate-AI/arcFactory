import { applySkill, planSkill, readBundledSkill, resolveTargets } from '../../adopt/skill.ts';
import { cleanText } from '../../adopt/safe.ts';
import { showArg } from '../../adopt/survey.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory skill install [--claude] [--codex] [--dir <path>] [--write]',
  '',
  'Installs the arcFactory skill (skills/arcfactory/SKILL.md in this repository) as <home>/.claude/skills/arcfactory/SKILL.md and/or <home>/.codex/skills/arcfactory/SKILL.md (default both).',
  '--dir <path> installs into <path>/arcfactory/SKILL.md instead. Dry by default: it lists what it would do and writes nothing.',
  'The installed file carries a marker line. A file that exists without that marker is never overwritten (exit 1, nothing written); a marked file is updated when its text differs.',
  'It writes only that one file per target and never edits a shell startup file.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { claude: { type: 'boolean' }, codex: { type: 'boolean' }, dir: { type: 'string' }, write: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  if (p.positionals.length !== 1 || p.positionals[0] !== 'install') return usageError(io, p.positionals.length === 0 ? 'skill needs a command: install' : `unknown skill command "${cleanText(p.positionals.join(' '))}"`, usage);
  const fail1 = (error: string, next: string, workChanged: 'no' | 'unknown' = 'no') => reportFailure(io, { error, stage: 'skill', workChanged, next });
  const text = readBundledSkill();
  if (!text.ok) return fail1(text.errors.join('; '), 'Run arcfactory from a complete checkout (skills/arcfactory/SKILL.md must exist and be valid).');
  const targets = resolveTargets({ claude: p.values.claude === true, codex: p.values.codex === true, ...(p.values.dir !== undefined ? { dir: p.values.dir } : {}), cwd: io.cwd, env: io.env, platform: io.platform });
  if (!targets.ok) return fail1(targets.errors.join('; '), 'Set HOME (USERPROFILE on Windows) or pass --dir <path>.');
  const plans = planSkill(targets.value, text.value);
  const refused = plans.filter((x) => x.state === 'refused');
  if (refused.length > 0) {
    return fail1(refused.map((r) => r.reason).join('; '), 'Move or rename the existing file yourself (or choose another place with --dir), then run "arcfactory skill install" again.');
  }
  const word = { create: 'create', update: 'update (our marked file differs)', unchanged: 'unchanged (already current)', refused: '' } as const;
  if (!p.values.write) {
    const L = ['ARCFACTORY SKILL INSTALL (dry run)', 'Nothing has been written.', ...plans.map((x) => `  ${word[x.state]}: ${x.file}`)];
    if (plans.some((x) => x.state !== 'unchanged')) L.push('', `To write: ${['arcfactory', 'skill', ...args, '--write'].map(showArg).join(' ')}`);
    else L.push('', 'Nothing to do.');
    io.stdout.write(`${L.join('\n')}\n`);
    return 0;
  }
  try { applySkill(plans, text.value); } catch (e) {
    return fail1(`could not write the skill: ${(e as Error).message}`, 'Check the directory is writable, then run "arcfactory skill install" again.', 'unknown');
  }
  const L = plans.map((x) => x.state === 'create' ? `created: ${x.file}` : x.state === 'update' ? `updated: ${x.file} (our marked file differed)` : `unchanged: ${x.file} (already current)`);
  if (plans.every((x) => x.state === 'unchanged')) L.push('No change: a second install is a no-op.');
  L.push('No shell startup file and no other file was touched. Restart the agent so it reloads its skills.');
  io.stdout.write(`${L.join('\n')}\n`);
  return 0;
}
