import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ENROLL_KINDS, existsSyncNoFollow, planEnroll, renderEnrollDry, writeRecipe } from '../../adopt/enroll.ts';
import type { EnrollOptions } from '../../adopt/enroll.ts';
import type { CheckKind } from '../../adopt/detect.ts';
import { cleanText } from '../../adopt/safe.ts';
import { showArg, surveyRepo } from '../../adopt/survey.ts';
import type { RepositoryClass } from '../../domain/types.ts';
import { loadPolicy, POLICY_FILE, REPOSITORY_CLASSES } from '../../project/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory enroll [path] [--write] [--only test,lint,typecheck,build] [--exclude <id>]...',
  '                         [--class fictional|internal|client|public] [--arcstack-version <x.y.z>] [--project <id>]',
  '                         [--runner-command <exe> [--runner-arg <a>]...] [--allow-dirty]',
  '',
  `Turns what "arcfactory survey" proposes into ${POLICY_FILE}. Dry by default: it prints the exact file and every other effect, and writes nothing.`,
  '--write creates that one file and nothing else (no ignore entry, no other file, no commit). It never overwrites an existing recipe, never changes a source,',
  'test or config file, and refuses on a dirty work tree unless --allow-dirty (enrolling should be a commit of its own).',
  'The proposed checks execute the repository\'s own scripts on this machine when slices run. A missing arcStack pin or runner is reported as "still needed", never invented;',
  '--write needs --arcstack-version because a recipe without it would not validate.',
].join('\n');

const OPTIONS = {
  write: { type: 'boolean' }, only: { type: 'string' }, exclude: { type: 'string', multiple: true }, class: { type: 'string' }, 'arcstack-version': { type: 'string' },
  project: { type: 'string' }, 'runner-command': { type: 'string' }, 'runner-arg': { type: 'string', multiple: true }, 'allow-dirty': { type: 'boolean' },
} as const;

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage, true);
  if (typeof p === 'number') return p;
  const v = p.values as Record<string, unknown>;
  if (p.positionals.length > 1) return usageError(io, 'enroll takes at most one path', usage);
  const only = typeof v['only'] === 'string' ? (v['only'] as string).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  if (only && (only.length === 0 || only.some((k) => !(ENROLL_KINDS as readonly string[]).includes(k)))) return usageError(io, `--only must be a comma list of ${ENROLL_KINDS.join(', ')}`, usage);
  const cls = v['class'] as string | undefined;
  if (cls !== undefined && !(REPOSITORY_CLASSES as readonly string[]).includes(cls)) return usageError(io, `--class must be one of ${REPOSITORY_CLASSES.join(', ')}`, usage);
  const rArgs = (v['runner-arg'] as string[] | undefined) ?? [];
  if (rArgs.length > 0 && v['runner-command'] === undefined) return usageError(io, '--runner-arg needs --runner-command', usage);

  const given = resolve(io.cwd, p.positionals[0] ?? '.');
  let root = given;
  try { root = realpathSync.native(given); } catch { /* the survey reports it */ }
  const survey = await surveyRepo(root, { platform: io.platform });
  const fail1 = (error: string, next: string, workChanged: 'no' | 'yes' | 'unknown' = 'no') => reportFailure(io, { error, stage: 'enroll', workChanged, next });
  if (!survey.ok) return fail1(survey.errors.join('; '), 'Pass an existing directory: arcfactory enroll <path>.');
  const report = survey.value;

  // Every refusal applies to the dry run too: a dry run must not promise what --write would refuse.
  if (existsSyncNoFollow(join(root, ...POLICY_FILE.split('/')))) {
    return fail1(`${POLICY_FILE} already exists; enroll never overwrites it`, 'Edit it by hand and run "arcfactory doctor". To start over, move the file aside yourself and run enroll again.');
  }
  if (!report.git.isRepo) return fail1(`${cleanText(root)} is not a Git work tree; arcFactory runs every slice in an isolated Git worktree`, 'Run "git init", commit your files, then run "arcfactory enroll" again.');
  if (report.git.isRoot === false) return fail1(`${cleanText(root)} is inside a Git work tree but is not its root`, 'Run "arcfactory enroll" with the repository root as the path.');
  if (report.git.dirty !== false && v['allow-dirty'] !== true) {
    return fail1(
      `the work tree is ${report.git.dirty === null ? 'in a state git status could not report' : `dirty (${report.git.changedEntries} changed or untracked entries)`}; enrolling should be a commit of its own, so it must start from a clean tree`,
      'Commit or stash your changes and run "arcfactory enroll" again, or add --allow-dirty if you accept mixing them.',
    );
  }

  const opts: EnrollOptions = {
    ...(only ? { only: only as CheckKind[] } : {}), ...(v['exclude'] ? { exclude: v['exclude'] as string[] } : {}), ...(cls ? { repositoryClass: cls as RepositoryClass } : {}),
    ...(v['arcstack-version'] !== undefined ? { arcstackVersion: v['arcstack-version'] as string } : {}), ...(v['project'] !== undefined ? { projectId: v['project'] as string } : {}),
    ...(v['runner-command'] !== undefined ? { runner: { command: v['runner-command'] as string, args: rArgs } } : {}),
  };
  const plan = planEnroll(report, opts);
  if (!plan.ok) return fail1(`the recipe would not be valid: ${plan.errors.join('; ')}`, 'Correct the flag named above and run "arcfactory enroll" again.');

  const withoutWrite = args.filter((a) => a !== '--write');
  const writeCommand = ['arcfactory', 'enroll', ...withoutWrite, '--write'].map(showArg).join(' ');
  if (!v['write']) {
    io.stdout.write(renderEnrollDry(plan.value, { root, writeCommand }));
    return 0;
  }
  if (!plan.value.writable) {
    return fail1('no arcStack version pin was given, and a recipe without one would not validate', `Run: ${['arcfactory', 'enroll', ...withoutWrite].map(showArg).join(' ')} --arcstack-version <x.y.z> --write (the version you have installed and tested; see docs/GATE0.md).`);
  }
  const wrote = writeRecipe(root, plan.value.recipeText);
  if (!wrote.ok) return fail1(wrote.message, wrote.reason === 'exists' ? 'Edit the existing recipe by hand and run "arcfactory doctor".' : 'Replace .arcfactory with a plain directory (or move it aside) and run "arcfactory enroll" again.');
  const check = loadPolicy(root);
  if (!check.ok) return fail1(`the recipe was written but did not load: ${check.errors.join('; ')}`, `Fix ${POLICY_FILE} by hand; this is a bug in enroll, please report it.`, 'yes');

  const L = [
    `wrote: ${POLICY_FILE} (${plan.value.checks.length} check${plan.value.checks.length === 1 ? '' : 's'}, project "${plan.value.projectId}")`,
    'Nothing else was written, and nothing was staged or committed. The recipe loads and passes the policy validation.',
    ...(report.git.dirty ? ['Note: you used --allow-dirty, so your uncommitted changes are still in the tree.'] : []),
    '', 'Review it, then:',
    `  1. git add .arcfactory && git commit -m "Enroll in arcFactory"   (your commit; arcFactory never commits)`,
    '  2. arcfactory init            (creates this project\'s approval key; the recipe already exists, so it needs no flags)',
    '  3. arcfactory handbook --write   (optional: tells coding agents how to work in this repository)',
    '  4. arcfactory doctor',
    '  5. draft docs/arcfactory/map.json, then arcfactory plan validate and arcfactory status',
  ];
  if (plan.value.stillNeeded.length > 0) { L.push('', 'Still needed'); for (const s of plan.value.stillNeeded) L.push(`  - ${s.what}: ${s.repair}`); }
  L.push('', 'The first live run also needs the Gate 0 facts (docs/GATE0.md).');
  io.stdout.write(`${L.join('\n')}\n`);
  return 0;
}
