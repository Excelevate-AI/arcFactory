import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { RepositoryClass } from '../domain/types.ts';
import { POLICY_FILE, validatePolicy } from '../project/index.ts';
import type { CheckKind } from './detect.ts';
import { toRecipeCheck } from './propose.ts';
import type { ProposedCheck } from './propose.ts';
import { cleanText } from './safe.ts';
import { showArg } from './survey.ts';
import type { SurveyReport } from './survey.ts';

export const ENROLL_KINDS: readonly CheckKind[] = ['test', 'lint', 'typecheck', 'build'];
export const PIN_PLACEHOLDER = '<needed: pass --arcstack-version x.y.z>';

export interface EnrollOptions {
  only?: readonly CheckKind[];
  exclude?: readonly string[];
  repositoryClass?: RepositoryClass;
  arcstackVersion?: string;
  runner?: { command: string; args: string[] };
  projectId?: string;
}

export interface StillNeeded { what: string; repair: string }

export interface EnrollPlan {
  /** The exact bytes `--write` creates. With no pin yet, `arcstackVersion` holds a placeholder and `writable` is false. */
  recipeText: string;
  writable: boolean;
  projectId: string;
  projectIdDerived: boolean;
  checks: ProposedCheck[];
  left: { id: string; why: string }[];
  stillNeeded: StillNeeded[];
}

export function slugOf(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return s || 'project';
}

/**
 * Pure: turn a survey into the recipe text. The recipe is validated by the project's own `validatePolicy` before anything is shown, so what
 * the dry run prints is what `loadProject` will accept. Nothing is invented: a missing pin or runner becomes a "still needed" line.
 */
export function planEnroll(report: SurveyReport, opts: EnrollOptions): Result<EnrollPlan> {
  const ids = new Set(report.checks.map((c) => c.id));
  const unknown = (opts.exclude ?? []).filter((id) => !ids.has(id));
  if (unknown.length > 0) return fail(`--exclude names ${unknown.map((u) => `"${cleanText(u)}"`).join(', ')}, which the survey did not propose (proposed ids: ${[...ids].join(', ') || 'none'})`);
  const left: EnrollPlan['left'] = [];
  const checks: ProposedCheck[] = [];
  for (const c of report.checks) {
    if (opts.only && !opts.only.includes(c.kind)) left.push({ id: c.id, why: `kind ${c.kind} is not in --only` });
    else if (opts.exclude?.includes(c.id)) left.push({ id: c.id, why: 'named in --exclude' });
    else checks.push(c);
  }
  // `guardPaths` live on one test check; if that check was left out, the guard paths go with it and the owner is told.
  const projectIdDerived = opts.projectId === undefined;
  const projectId = opts.projectId ?? slugOf(basename(report.root));
  const doc: Record<string, unknown> = { projectId, arcstackVersion: opts.arcstackVersion ?? PIN_PLACEHOLDER };
  if (opts.repositoryClass) doc['repositoryClass'] = opts.repositoryClass;
  if (opts.runner) doc['runner'] = { command: opts.runner.command, args: opts.runner.args };
  doc['checks'] = checks.map(toRecipeCheck);

  const writable = opts.arcstackVersion !== undefined;
  // Validate with a real pin so everything except the pin itself is checked even when the pin is still missing.
  const valid = validatePolicy({ ...doc, arcstackVersion: opts.arcstackVersion ?? '0.0.0' });
  if (!valid.ok) return fail(...valid.errors.map((e) => cleanText(e)));
  const stillNeeded: StillNeeded[] = [];
  if (!writable) stillNeeded.push({ what: 'the arcStack version pin (arcstackVersion)', repair: 'pass --arcstack-version <x.y.z>: the exact arcStack version you have installed and tested (docs/GATE0.md says how to find it). It is never guessed, and "--write" will not create a recipe without it.' });
  if (!opts.runner) stillNeeded.push({ what: 'a role runner (the maker/checker bridge)', repair: 'add "runner": {"command": "<executable>", "args": ["<script>"]} to .arcfactory/project.json, or pass --runner-command and --runner-arg; it must speak the arcStack bridge contract. "arcfactory run" refuses until one exists.' });
  if (!opts.repositoryClass) stillNeeded.push({ what: 'a repository class (repositoryClass)', repair: 'pass --class fictional|internal|client|public. Undeclared is treated like fictional: a guided run needs no boundary receipt and says "not verified". internal, client and public need a passing "arcfactory boundary-check" first (ADR-004), and ADR-004 allows owner-owned repositories only for now.' });
  if (!checks.some((c) => c.required)) stillNeeded.push({ what: 'at least one required check', repair: 'no required check was proposed, so no maker can be admitted: add the checks you trust to .arcfactory/project.json (executable plus args, never a shell string).' });
  return ok({ recipeText: `${JSON.stringify(doc, null, 2)}\n`, writable, projectId, projectIdDerived, checks, left, stillNeeded });
}

/** The recipe, what it will execute, and every other effect, for the dry run and for the line after a write. */
export function renderEnrollDry(plan: EnrollPlan, o: { root: string; writeCommand: string }): string {
  const L: string[] = [];
  L.push('ARCFACTORY ENROLL (dry run)', 'Nothing has been written. This is exactly what "--write" would do.', `Repository: ${o.root}`, '');
  L.push(`Would create: ${POLICY_FILE}`, '--- begin file ---', plan.recipeText.replace(/\n$/, ''), '--- end file ---', '');
  L.push('Every other effect: none. No source, test, config or ignore file is created, changed, moved or deleted, nothing is staged or committed, and no private state is created.');
  L.push('', 'What the proposed checks are (the file above holds only the command, arguments, timeout, required flag and guard paths)');
  if (plan.checks.length === 0) L.push('  none');
  for (const c of plan.checks) L.push(`  ${c.id} [${c.confidence}, ${c.required ? 'required' : 'optional'}] ${[c.command, ...c.args].map(showArg).join(' ')}   from ${c.source}`);
  for (const l of plan.left) L.push(`  left out: ${l.id} (${l.why})`);
  L.push('', 'Security: these checks execute the repository\'s own scripts on this machine whenever a slice runs, in a clean export of the committed candidate.',
    'Read them before you write. Only low-confidence checks are marked "required": false by default; nothing here was run to find it out.');
  if (plan.projectIdDerived) L.push(`projectId "${plan.projectId}" came from the folder name; pass --project <id> to choose another.`);
  if (plan.stillNeeded.length > 0) {
    L.push('', 'Still needed');
    for (const s of plan.stillNeeded) L.push(`  - ${s.what}: ${s.repair}`);
  }
  L.push('', 'To write it', `  ${o.writeCommand}`);
  return `${L.join('\n')}\n`;
}

export type WriteOutcome = { ok: true } | { ok: false; reason: 'exists' | 'unsafe'; message: string };

/** Create `.arcfactory/project.json` and nothing else. Never overwrites (exclusive create) and never writes through a symlink. */
export function writeRecipe(root: string, text: string): WriteOutcome {
  const dir = join(root, '.arcfactory');
  const file = join(root, ...POLICY_FILE.split('/'));
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'unsafe', message: '.arcfactory exists but is not a plain directory (a symbolic link or a file); arcFactory will not write through it' };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    mkdirSync(dir);
  }
  if (existsSyncNoFollow(file)) return { ok: false, reason: 'exists', message: `${POLICY_FILE} already exists` };
  try {
    writeFileSync(file, text, { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, reason: 'exists', message: `${POLICY_FILE} already exists` };
    throw e;
  }
  return { ok: true };
}

/** True for anything at the path, including a dangling symlink. */
export function existsSyncNoFollow(path: string): boolean {
  try { lstatSync(path); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; }
}
