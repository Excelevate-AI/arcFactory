import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { validatePolicy } from '../project/index.ts';
import { detectRepo } from './detect.ts';
import type { Ecosystem, Skipped } from './detect.ts';
import { readGitFacts } from './gitfacts.ts';
import type { GitFacts } from './gitfacts.ts';
import { guardCandidates } from './guards.ts';
import type { GuardMatch } from './guards.ts';
import { proposeChecks } from './propose.ts';
import type { ProposedCheck } from './propose.ts';
import { cleanText, readCapped, scrubDeep } from './safe.ts';
import { HANDBOOK_BEGIN_PREFIX } from './handbook-text.ts';
import { buildIndex } from '../lens/build.ts';
import { blastHints, buildGraph, HINT_MIN_IMPORTERS } from '../lens/query.ts';
import type { BlastHint } from '../lens/query.ts';

export const SURVEY_SCHEMA_VERSION = 1;

export interface AgentFile { path: string; kind: 'file' | 'directory' | 'symlink'; handbook: 'present' | 'absent' | 'not_applicable' }

export interface SurveyReport {
  schemaVersion: 1;
  tool: 'arcfactory';
  readOnly: true;
  root: string;
  git: GitFacts;
  ecosystems: Ecosystem[];
  checks: ProposedCheck[];
  notProposed: Skipped[];
  guards: {
    candidates: GuardMatch[]; attachedTo: string | null; proposedPaths: string[];
    /** ADVISORY. Guard candidates that many indexed files import from outside (see docs/LENS.md); empty when none reaches the threshold or the scan could not run. */
    blastHints: BlastHint[];
  };
  /** What the blast-radius hint could see: a static import scan built in memory (nothing saved, nothing run), or null when it could not be built. */
  lens: { filesIndexed: number; notIndexed: Array<{ language: string; files: number }>; minImporters: number } | null;
  agentFiles: AgentFile[];
  recipe: { state: 'absent' | 'valid' | 'invalid' | 'unreadable'; problems: string[] };
  shape: { filesVisited: number; truncated: boolean; symlinksSkipped: number; skippedDirs: string[]; byExtension: { ext: string; count: number }[]; otherExtensions: number };
  /** Plain-language "could not detect" lines. */
  undetermined: string[];
  next: string[];
}

export interface SurveyOptions { platform: string; maxWalkFiles?: number }

const AGENT_PATHS: readonly { path: string; dir: boolean }[] = [
  { path: 'AGENTS.md', dir: false }, { path: 'CLAUDE.md', dir: false }, { path: '.claude', dir: true }, { path: '.cursor', dir: true },
  { path: '.cursorrules', dir: false }, { path: '.github/copilot-instructions.md', dir: false },
];

function agentFiles(root: string): AgentFile[] {
  const out: AgentFile[] = [];
  for (const a of AGENT_PATHS) {
    let st;
    try { st = lstatSync(join(root, ...a.path.split('/'))); } catch { continue; }
    if (st.isSymbolicLink()) { out.push({ path: a.path, kind: 'symlink', handbook: 'not_applicable' }); continue; }
    if (st.isDirectory()) { out.push({ path: a.path, kind: 'directory', handbook: 'not_applicable' }); continue; }
    if (!st.isFile()) continue;
    const r = a.path.endsWith('.md') ? readCapped(root, a.path, 2 * 1024 * 1024) : null;
    out.push({ path: a.path, kind: 'file', handbook: r === null ? 'not_applicable' : r.kind === 'text' ? (r.text.includes(HANDBOOK_BEGIN_PREFIX) ? 'present' : 'absent') : 'not_applicable' });
  }
  return out;
}

function recipeState(root: string): SurveyReport['recipe'] {
  const r = readCapped(root, '.arcfactory/project.json', 256 * 1024);
  if (r.kind === 'absent') return { state: 'absent', problems: [] };
  if (r.kind !== 'text') return { state: 'unreadable', problems: [`.arcfactory/project.json is ${r.kind === 'too_large' ? 'too large' : r.kind === 'symlink' ? 'a symbolic link' : r.kind === 'binary' ? 'binary' : 'not readable'}`] };
  let doc: unknown;
  try { doc = JSON.parse(r.text); } catch (e) { return { state: 'invalid', problems: [`not valid JSON: ${cleanText((e as Error).message).slice(0, 120)}`] }; }
  const v = validatePolicy(doc);
  return v.ok ? { state: 'valid', problems: [] } : { state: 'invalid', problems: v.errors.slice(0, 8).map((e) => cleanText(e)) };
}

function extOf(path: string): string {
  const base = path.split('/').pop()!;
  const i = base.lastIndexOf('.');
  if (i < 0) return '(none)';
  if (i === 0) return '(dotfile)';
  return base.slice(i).toLowerCase();
}

function shapeOf(walk: ReturnType<typeof detectRepo>['walk']): SurveyReport['shape'] {
  const counts = new Map<string, number>();
  for (const f of walk.files) counts.set(extOf(f.path), (counts.get(extOf(f.path)) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const top = sorted.slice(0, 15);
  return {
    filesVisited: walk.files.length, truncated: walk.truncated, symlinksSkipped: walk.symlinksSkipped, skippedDirs: [...walk.skippedDirs].sort(),
    byExtension: top.map(([ext, count]) => ({ ext, count })), otherExtensions: sorted.slice(15).reduce((n, [, c]) => n + c, 0),
  };
}

/** Quote a path for display in a suggested command. Display only: nothing is ever run through a shell. */
export function showArg(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s) ? s : JSON.stringify(s);
}

/** Read-only survey of one directory. Writes nothing; executes nothing from the repository. `fail` only when the path is not a readable directory. */
export async function surveyRepo(root: string, opts: SurveyOptions): Promise<Result<SurveyReport>> {
  try {
    if (!statSync(root).isDirectory()) return fail(`${cleanText(root)} is not a directory`);
  } catch (e) {
    return fail(`${cleanText(root)} cannot be read (${cleanText((e as NodeJS.ErrnoException).code ?? 'error')})`);
  }
  const git = await readGitFacts(root);
  const det = detectRepo(root, { platform: opts.platform, ...(opts.maxWalkFiles !== undefined ? { maxWalkFiles: opts.maxWalkFiles } : {}) });
  const guards = guardCandidates(det.walk.files.map((f) => f.path));
  const proposal = proposeChecks(det.candidates, guards);
  let hints: BlastHint[] = [];
  let lensSeen: SurveyReport['lens'] = null;
  try {
    // A static scan of imports, built in memory from the files' text: nothing is saved and nothing from the repository is run.
    const { index } = buildIndex(root, opts.maxWalkFiles !== undefined ? { maxVisited: opts.maxWalkFiles } : {});
    hints = blastHints(buildGraph(index), guards.map((m) => m.path));
    lensSeen = { filesIndexed: index.files.length, notIndexed: index.coverage.notIndexed.map((x) => ({ language: x.language, files: x.files })), minImporters: HINT_MIN_IMPORTERS };
  } catch { /* advisory only: a failure here changes nothing else in the survey */ }
  const agents = agentFiles(root);
  const recipe = recipeState(root);

  const undetermined = [...det.undetermined];
  if (det.walk.truncated) undetermined.push('the file walk stopped at its cap, so counts and guard candidates are partial');
  if (det.walk.unreadableDirs > 0) undetermined.push(`${det.walk.unreadableDirs} director${det.walk.unreadableDirs === 1 ? 'y' : 'ies'} could not be listed`);
  if (det.walk.symlinksSkipped > 0) undetermined.push(`${det.walk.symlinksSkipped} symbolic link${det.walk.symlinksSkipped === 1 ? '' : 's'} not followed or listed`);
  if (det.ecosystems.length === 0) undetermined.push('no known build system was recognised (no package.json, pyproject.toml, go.mod, Cargo.toml, pom.xml, Gradle, .NET, Gemfile, composer.json or Makefile at any depth)');
  else if (proposal.checks.length === 0) undetermined.push('no check could be proposed: the project may run its tests some way this static survey does not read; add checks to the recipe yourself');
  if (!git.isRepo) undetermined.push('this directory is not a Git work tree; arcFactory runs every slice in an isolated Git worktree, so it needs one');
  else {
    if (git.isRoot === false) undetermined.push('this path is inside a Git work tree but is not its root; arcFactory enrolls the repository root');
    if (git.hashFormat === null) undetermined.push('the Git object format (sha1 or sha256) could not be detected');
    if (git.unborn) undetermined.push('the repository has no commit yet; arcFactory needs a committed starting point');
    if (git.shallow) undetermined.push('this is a shallow clone; history-based features may be limited');
  }
  if (proposal.checks.some((c) => /^(?:npm|pnpm|yarn|bun)$/.test(c.command))) {
    undetermined.push('checks run in a clean export of the committed candidate, so dependencies installed in your working copy (node_modules) are not there; a check that needs them will be blocked until it installs what it needs itself');
  }
  undetermined.push('test coverage, flaky tests, required services and environment variables were not examined');

  const next: string[] = [];
  const rootArg = showArg(root);
  if (recipe.state === 'valid') next.push('arcfactory doctor', ...(agents.some((a) => a.handbook === 'present') ? [] : [`arcfactory handbook ${rootArg}`]));
  else if (recipe.state === 'absent') next.push(git.isRepo ? `arcfactory enroll ${rootArg}` : 'git init, commit your files, then arcfactory survey again');
  else next.push('fix .arcfactory/project.json (arcfactory enroll never overwrites it), then arcfactory doctor');

  const report: SurveyReport = {
    schemaVersion: SURVEY_SCHEMA_VERSION, tool: 'arcfactory', readOnly: true, root, git,
    ecosystems: det.ecosystems, checks: proposal.checks, notProposed: [...det.skipped, ...proposal.rejected],
    guards: { candidates: guards, attachedTo: proposal.guardAttachedTo, proposedPaths: proposal.guardPaths, blastHints: hints }, lens: lensSeen,
    agentFiles: agents, recipe, shape: shapeOf(det.walk), undetermined: [...new Set(undetermined)], next,
  };
  // One choke point: whatever a repository's file names, workflow lines or scripts contained, nothing reaches output with a control character in it.
  return ok(scrubDeep(report) as SurveyReport);
}

const YES = (b: boolean | null): string => (b === null ? 'could not detect' : b ? 'yes' : 'no');

/** The plain-language report. */
export function renderSurvey(r: SurveyReport): string {
  const L: string[] = [];
  const g = r.git;
  L.push('ARCFACTORY SURVEY', 'Read-only: nothing was written and nothing from this repository was executed.', `Path: ${r.root}`, '', 'What we found');
  if (!g.isRepo) L.push('  Git: not a Git work tree');
  else {
    L.push(`  Git: ${g.isRoot === false ? 'inside a work tree (not its root)' : 'work tree root'}, branch ${g.branch ?? 'none (no commit yet)'}, ${g.dirty === null ? 'cleanliness could not be detected' : g.dirty ? `dirty (${g.changedEntries} changed or untracked entries)` : 'clean'}`);
    L.push(`       object format: ${g.hashFormat ?? 'could not detect'}; remotes: ${g.remotes.length > 0 ? `${g.remotes.join(', ')} (names only)` : 'none'}; worktrees: ${g.worktreeSupport === null ? 'could not detect' : g.worktreeSupport ? 'supported' : 'not available'}${g.gitVersion ? `; git ${g.gitVersion}` : ''}`);
  }
  if (r.ecosystems.length === 0) L.push('  Ecosystems: none recognised');
  for (const e of r.ecosystems) {
    const bits = Object.entries(e.details).filter(([, v]) => v !== null && v !== false).map(([k, v]) => (v === true ? k : `${k} ${v}`));
    L.push(`  ${e.label}: ${e.evidence.join(', ')}${e.rootLevel ? '' : ' (not at the root)'}${bits.length ? ` [${bits.join('; ')}]` : ''}`);
  }
  const s = r.shape;
  L.push(`  Files: ${s.filesVisited}${s.truncated ? '+ (walk capped)' : ''} visited; ${s.byExtension.map((x) => `${x.ext} ${x.count}`).join(', ') || 'none'}${s.otherExtensions > 0 ? `, ${s.otherExtensions} more in other extensions` : ''}`);
  if (s.skippedDirs.length > 0) L.push(`         not walked: ${s.skippedDirs.join(', ')}`);
  L.push(r.agentFiles.length === 0 ? '  Agent files: none (AGENTS.md, CLAUDE.md, .claude/, .cursor/ and .github/copilot-instructions.md were not found)'
    : `  Agent files: ${r.agentFiles.map((a) => `${a.path}${a.kind === 'directory' ? '/' : ''}${a.kind === 'symlink' ? ' (symlink)' : ''}${a.handbook === 'present' ? ' [arcFactory handbook block present]' : a.handbook === 'absent' ? ' [no arcFactory handbook block]' : ''}`).join(', ')} (listed only; none was changed)`);
  L.push(`  arcFactory recipe: ${r.recipe.state === 'absent' ? 'none yet (.arcfactory/project.json)' : r.recipe.state === 'valid' ? 'already present and valid' : `present but ${r.recipe.state}: ${r.recipe.problems.join('; ')}`}`);

  L.push('', 'What we propose (shown, not written; "arcfactory enroll" turns it into a recipe)');
  if (r.checks.length === 0) L.push('  no checks');
  for (const c of r.checks) {
    L.push(`  ${c.id} [${c.confidence}${c.required ? ', required' : ', optional'}] ${[c.command, ...c.args].map(showArg).join(' ')}`);
    L.push(`      from ${c.source}${c.alsoSeenIn ? `; also in ${c.alsoSeenIn.join(', ')}` : ''}${c.note ? `. Note: ${c.note}` : ''}`);
  }
  if (r.checks.length > 0) L.push('  These checks run the repository\'s own scripts on this machine when a slice runs. Only low-confidence checks default to optional.');
  L.push('', 'Guard candidates (paths a maker must not change without a human gate; matched on path names only)');
  if (r.guards.candidates.length === 0) L.push('  none matched');
  for (const m of r.guards.candidates) {
    const notes = [m.alreadyGuarded ? 'already guarded by default' : null, m.gates.length > 0 ? `risk rules add: ${m.gates.join(', ')}` : null].filter(Boolean);
    L.push(`  ${m.path}  [${m.category}] ${m.reason}${notes.length ? `; ${notes.join('; ')}` : ''}`);
  }
  if (r.guards.blastHints.length > 0) {
    const cov = r.lens;
    L.push(`  Blast-radius hint (ADVISORY: a static scan of imports, not a boundary; ${cov ? `${cov.filesIndexed} TypeScript/JavaScript/Python files indexed${cov.notIndexed.length ? `; not indexed: ${cov.notIndexed.map((x) => `${x.language} ${x.files}`).join(', ')}` : ''}` : 'coverage unknown'}):`);
    for (const h of r.guards.blastHints) L.push(`    ${h.path}  imported from ${h.importers} file${h.importers === 1 ? '' : 's'} outside it (${h.transitive} counting files that import those); a change here reaches more code than its size suggests`);
    L.push('    Only code paths are measured (names are matched from import statements); "arcfactory lens blast <file>" shows the files.');
  }
  if (r.guards.proposedPaths.length > 0) L.push(`  ${r.guards.proposedPaths.length} of these are proposed as "guardPaths" on check ${r.guards.attachedTo}.`);
  else if (r.guards.candidates.some((m) => !m.alreadyGuarded)) L.push('  No test check was proposed, so these could not be attached: add them to a check\'s "guardPaths" yourself.');

  if (r.notProposed.length > 0) {
    L.push('', 'Seen but not proposed');
    for (const n of r.notProposed.slice(0, 25)) L.push(`  ${n.source}: ${n.reason}`);
    if (r.notProposed.length > 25) L.push(`  ... and ${r.notProposed.length - 25} more`);
  }
  L.push('', 'What we could NOT determine');
  for (const u of r.undetermined) L.push(`  - ${u}`);
  L.push('', 'Next', ...r.next.map((n) => `  ${n}`));
  return `${L.join('\n')}\n`;
}

export function surveyJson(r: SurveyReport): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}
