import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, isAbsolute } from 'node:path';
import type { ProjectMap } from '../../domain/types.ts';
import { sanitize } from '../../packet/index.ts';
import { readMap } from '../../plan/index.ts';
import { requirementsApprovalPayload } from '../../policy/index.ts';
import { checkRequirements, DEFAULT_REQUIREMENTS_FILE } from '../../requirements/check.ts';
import { PLACEHOLDER_MARK } from '../../requirements/coverage.ts';
import { describeRequirements } from '../../requirements/evidence.ts';
import { shortDigest, shown } from '../../requirements/schema.ts';
import { inspectApprovalKey } from '../../store/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { approverProblem } from '../approver.ts';
import { signerFor, verifiedApprovals } from '../approvals.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore, readEvents } from '../project.ts';
import type { ProjectCtx } from '../project.ts';
import { requirementsEvidenceFor } from '../requirementsGate.ts';
import { judgeLabelsFor, judgeSuitesFor } from '../judgeGate.ts';
import { MAP_FILE } from './plan.ts';

export const usage = [
  'usage: arcfactory requirements init [--write]',
  '       arcfactory requirements check [--json]',
  '       arcfactory requirements show',
  '       arcfactory requirements approve --as "<Name>" [--yes-risk]',
  '',
  'The requirements ledger is optional. A project opts in by naming a requirements file in the map ("requirements": { "file": "..." }) and by listing,',
  'on each slice, the requirement ids it "covers". The file holds stable ids (FR-1, NFR-2, AC-3) with one plain observable statement each.',
  '  init     writes a skeleton with two placeholder requirements that fail "check" until you edit them. Dry by default; --write creates the file; it never overwrites.',
  '  check    read-only. Validates the file and lists every uncovered, unknown, unproved and placeholder requirement with its repair. Exit 0 clean, 2 problems, 1 error.',
  '  show     read-only. The coverage matrix and the approval state.',
  '  approve  a named owner signs the exact content (it needs "check" to pass and a typed "yes" on a terminal or --yes-risk). Editing a requirement voids it;',
  '           whitespace and key order do not. With the opt-in in the map, "run" and "resume" start no maker until the plan AND the requirements are approved.',
  'What this proves: the owner approved the requirement text and which slices declare them. It does not prove that the checks test the requirement.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'init') return init(rest, io);
  if (sub === 'check') return check(rest, io);
  if (sub === 'show') return show(rest, io);
  if (sub === 'approve') return approve(rest, io);
  return usageError(io, sub ? `unknown requirements command "${sub}"` : 'requirements needs a command', usage);
}

const t = (s: string): string => sanitize(s);

async function loadMapFor(io: Io, ctx: ProjectCtx, stage: string): Promise<ProjectMap | null> {
  const map = await readMap(ctx.repoRoot);
  if (map.ok) return map.value;
  const missing = map.errors.some((e) => e.startsWith('map not found'));
  reportFailure(io, {
    error: missing ? `${MAP_FILE} not found` : `map is not valid: ${map.errors.join('; ')}`, stage, workChanged: 'no',
    next: missing ? 'Run "arcfactory start" to write a brief proposal, then draft the map.' : `Fix the listed problems in ${MAP_FILE}, then run "arcfactory plan validate".`,
  });
  return null;
}

// ---- init -----------------------------------------------------------------------------------------------------------------------

function skeleton(projectId: string): string {
  return `${JSON.stringify({
    schemaVersion: 1, projectId,
    requirements: [
      { id: 'FR-1', kind: 'functional', text: `${PLACEHOLDER_MARK} Write one observable statement of what the software must do, for example "A signed-in user can export their data as CSV".` },
      { id: 'AC-1', kind: 'acceptance', text: `${PLACEHOLDER_MARK} Write one observable statement that tells you the work is done, for example "The export of 100 rows opens in a spreadsheet with 100 data rows".`, note: 'Delete this note. Keep each statement to one line; give every requirement a stable id and never reuse one.' },
    ],
  }, null, 2)}\n`;
}

async function init(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { write: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'requirements');
  if (!ctx) return 1;
  const existing = await readMap(ctx.repoRoot);
  const optedIn = existing.ok ? existing.value.requirements?.file : undefined;
  const rel = optedIn ?? DEFAULT_REQUIREMENTS_FILE;
  const abs = join(ctx.repoRoot, ...rel.split('/'));
  const refuse = (error: string, next: string, work: 'no' | 'unknown' = 'no') => reportFailure(io, { error, stage: 'requirements', workChanged: work, next });
  let there = false;
  try { lstatSync(abs); there = true; } catch { /* absent */ }
  if (there) return refuse(`${t(rel)} already exists; init never overwrites a file`, `Edit ${t(rel)} yourself, or move it aside and run "arcfactory requirements init" again; then run "arcfactory requirements check".`);
  const text = skeleton(ctx.policy.projectId);
  const optIn = `requirements: { "file": "${rel}" }`;
  const nextSteps = [
    `1. Edit every requirement in ${rel}: one observable statement each, stable ids, no placeholders (check fails until you do).`,
    existing.ok && optedIn ? `2. Add a "covers" list to each slice in ${MAP_FILE} naming the ids it delivers (a plan revision).` : `2. In ${MAP_FILE} add ${optIn} and a "covers" list to each slice naming the ids it delivers (a plan revision: "arcfactory plan revise", then "plan approve").`,
    '3. Run "arcfactory requirements check", then "arcfactory requirements approve --as \\"<Name>\\"".',
  ];
  if (p.values.write !== true) {
    io.stdout.write(`Would write ${rel}:\n${text}\n${nextSteps.join('\n')}\nNothing was written. Run with --write to create the file.\n`);
    return 0;
  }
  try {
    mkdirSync(dirname(abs), { recursive: true });
    const realRoot = realpathSync.native(ctx.repoRoot);
    const realParent = realpathSync.native(dirname(abs));
    const r = relative(realRoot, realParent);
    if (r.startsWith('..') || isAbsolute(r)) return refuse(`${t(dirname(rel))} resolves outside the repository (a symbolic link or junction)`, 'Replace the link with a real directory inside the repository; nothing was written.');
    writeFileSync(abs, text, { flag: 'wx' });
  } catch (e) {
    return refuse(`${t(rel)} could not be written: ${t((e as Error).message)}`, 'Check the directory is writable, then run the command again.', 'unknown');
  }
  io.stdout.write(`wrote ${rel} (two placeholder requirements; "arcfactory requirements check" fails until you edit them)\n${nextSteps.join('\n')}\n`);
  return 0;
}

// ---- check ----------------------------------------------------------------------------------------------------------------------

async function check(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { json: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'requirements');
  if (!ctx) return 1;
  const map = await loadMapFor(io, ctx, 'requirements');
  if (!map) return 1;
  const judgeLabels = judgeLabelsOf(io, ctx);
  const report = checkRequirements({ map, repoRoot: ctx.repoRoot, checks: ctx.policy.checks, ...(judgeLabels ? { judgeLabels } : {}) });
  const code = report.ok ? 0 : 2;
  if (p.values.json) {
    io.stdout.write(`${JSON.stringify({ schema: 'arcfactory.requirements-check/1', used: report.used, path: report.path, ok: report.ok, digest: report.digest ?? null, counts: report.counts ?? null, coverage: report.coverage ?? null, problems: report.problems, info: report.info }, null, 2)}\n`);
    return code;
  }
  if (!report.used) {
    io.stdout.write(`The requirements ledger is not in use: the map has no "requirements" key. Nothing to check.\n${report.info.map((i) => `info: ${t(i)}\n`).join('')}`);
    return 0;
  }
  const out = [`REQUIREMENTS CHECK: ${t(report.path!)}${report.digest ? ` (digest ${shortDigest(report.digest)})` : ''}`];
  if (report.counts && report.coverage) {
    out.push(`${report.counts.requirements} requirement${report.counts.requirements === 1 ? '' : 's'}, ${report.counts.covered} covered, ${report.counts.proved} proved.`, '', matrix(report.coverage, report.content!.requirements.length > 0));
  }
  if (report.problems.length === 0) out.push('', 'No problems.');
  else {
    out.push('', `PROBLEMS (${report.problems.length}):`);
    report.problems.forEach((pr, i) => out.push(`${i + 1}. [${pr.code}] ${t(pr.message)}`, `   repair: ${t(pr.repair)}`));
  }
  io.stdout.write(`${out.join('\n')}\n`);
  return code;
}

/** For a recipe with judge checks: which requirement ids each check's APPROVED hidden suite is labelled with. Read-only; undefined when there is no judge check. */
function judgeLabelsOf(io: Io, ctx: ProjectCtx): ReturnType<typeof judgeLabelsFor> {
  if (!ctx.policy.checks.some((c) => c.kind === 'judge')) return undefined;
  const events = readEvents(io, ctx, 'requirements');
  return judgeLabelsFor(ctx, events ? judgeSuitesFor(ctx, verifiedApprovals(ctx, events, null)) : undefined);
}

const JUDGED = 'judged by approved hidden tests';

function pad(cols: string[][], widths?: number[]): string[] {
  const w = widths ?? cols[0]!.map((_, i) => Math.max(...cols.map((r) => r[i]!.length)));
  return cols.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!)) ).join('  ').trimEnd());
}

function matrix(cov: NonNullable<ReturnType<typeof checkRequirements>['coverage']>, any: boolean): string {
  if (!any) return '';
  const rows = [['Requirement', 'Covered by', 'Proved'], ...cov.byRequirement.map((r) => [r.id, r.slices.join(', ') || 'no slice', (r.judgedBy && r.judgedBy.length > 0 ? JUDGED : r.proved ? 'proved' : 'NOT proved')])];
  const bySlice = cov.bySlice.map((s) => `  ${t(s.slice)} covers ${s.covers.length === 0 ? 'nothing' : s.covers.map((c) => shown(c)).join(', ')}`);
  return ['Coverage by requirement:', ...pad(rows).map((l) => `  ${l}`), '', 'Coverage by slice:', ...bySlice].join('\n');
}

// ---- show -----------------------------------------------------------------------------------------------------------------------

const clip = (s: string, n = 72): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

async function show(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'requirements');
  if (!ctx) return 1;
  const map = await loadMapFor(io, ctx, 'requirements');
  if (!map) return 1;
  const events = readEvents(io, ctx, 'requirements');
  if (!events) return 1;
  const judgeLabels = judgeLabelsFor(ctx, judgeSuitesFor(ctx, verifiedApprovals(ctx, events, null)));
  const report = checkRequirements({ map, repoRoot: ctx.repoRoot, checks: ctx.policy.checks, ...(judgeLabels ? { judgeLabels } : {}) });
  if (!report.used) {
    io.stdout.write(`The requirements ledger is not in use: the map has no "requirements" key.\n${report.info.map((i) => `info: ${t(i)}\n`).join('')}`);
    return 0;
  }
  const ledger = verifiedApprovals(ctx, events, null);
  const evidence = requirementsEvidenceFor(ctx, map, ledger);
  const out = [`REQUIREMENTS: ${t(report.path!)}`];
  if (report.content && report.coverage) {
    const by = new Map(report.coverage.byRequirement.map((r) => [r.id, r] as const));
    const rows = [['ID', 'Kind', 'Covered by', 'Proved', 'Text'], ...report.content.requirements.map((r) => {
      const c = by.get(r.id);
      return [r.id, r.kind, c && c.slices.length > 0 ? c.slices.join(', ') : 'none', (c?.judgedBy && c.judgedBy.length > 0 ? JUDGED : c?.proved ? 'yes' : 'no'), clip(t(r.text))];
    })];
    out.push(...pad(rows));
  }
  if (report.problems.length > 0) out.push('', `${report.problems.length} problem${report.problems.length === 1 ? '' : 's'}; run "arcfactory requirements check" for the list.`);
  const key = inspectApprovalKey({ stateDir: ctx.stateDir });
  out.push('', describeRequirements(evidence).line, key.ok && key.value.state === 'recorded' ? `Approval key: ${key.value.fingerprint}, created by arcfactory init at ${key.value.createdAt}.` : 'Approval key: not recorded; run "arcfactory init" before approving.');
  out.push('', 'What this proves: that the owner approved the requirement text and which slices declare them. It does not prove that the checks test the requirement.');
  io.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

// ---- approve --------------------------------------------------------------------------------------------------------------------

async function approve(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { as: { type: 'string' }, 'yes-risk': { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const who = p.values.as?.trim();
  if (!who) return usageError(io, 'requirements approve needs --as "<Name>": the named human approving these exact requirements', usage);
  const ctx = await loadProject(io, 'requirements');
  if (!ctx) return 1;
  const map = await loadMapFor(io, ctx, 'requirements');
  if (!map) return 1;
  const now = io.clock.now().toISOString();
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'requirements', workChanged: 'no', next });
  if (map.requirements === undefined) return refuse(`the map has no "requirements" key, so there is nothing to approve`, `To use the ledger, add requirements: { "file": "${DEFAULT_REQUIREMENTS_FILE}" } to ${MAP_FILE} (a plan revision), or run "arcfactory requirements init".`);
  const problem = approverProblem(who, now);
  if (problem) return refuse(problem, 'Run the command again with your own name in --as.');
  const owners = [...new Set(map.slices.map((s) => s.owner))];
  if (!owners.includes(who)) return refuse(`approver "${who}" is not a named owner of this map (owners: ${owners.join(', ')})`, 'Run the command again as one of the owners named on a slice.');
  const report = checkRequirements({ map, repoRoot: ctx.repoRoot, checks: ctx.policy.checks });
  if (!report.ok || !report.content || !report.digest || !report.counts) {
    const first = report.problems[0];
    return refuse(`the requirements do not pass "arcfactory requirements check" (${report.problems.length} problem${report.problems.length === 1 ? '' : 's'})${first ? `: ${first.message}` : ''}`, 'Run "arcfactory requirements check", fix each listed problem, then approve.');
  }
  const events = readEvents(io, ctx, 'requirements');
  if (!events) return 1;
  const ledger = verifiedApprovals(ctx, events, null);
  const already = ledger.requirementsApprovals.find((r) => r.projectId === map.projectId && r.requirementsDigest === report.digest);
  if (already) return refuse(`these requirements (digest ${shortDigest(report.digest)}) are already approved by ${already.approver} (${already.approvalId})`, 'Nothing to do: edit the requirements first if you mean to change them.');

  // The key is checked before anything is shown or written, exactly as plan approve does.
  const keyed = await signerFor(io, ctx, 'requirements');
  if (!keyed) return 1;
  const kinds = (k: string) => report.content!.requirements.filter((r) => r.kind === k).length;
  const sliceNames = [...new Set(report.coverage!.byRequirement.flatMap((r) => r.slices))];
  const confirmed = await confirmAction(io, [
    `Approve the requirements of ${map.projectId} as ${who}.`,
    `File: ${report.path}, digest ${shortDigest(report.digest)}. A change to any requirement voids this approval; whitespace and key order do not.`,
    `Requirements: ${report.counts.requirements} (functional ${kinds('functional')}, quality ${kinds('quality')}, acceptance ${kinds('acceptance')}).`,
    `Coverage: ${report.counts.covered} covered, ${report.counts.proved} proved, by slice${sliceNames.length === 1 ? '' : 's'} ${sliceNames.join(', ')}.`,
    'This approves the requirement text and which slices declare them; it does not prove the checks test them.',
    `Owners named on this map: ${owners.join(', ')}.`,
    keyed.line,
  ], { yes: p.values['yes-risk'] === true, question: 'Approve the requirements?' });
  if (confirmed !== 'confirmed') {
    return refuse('approval of the requirements was not confirmed; nothing was recorded',
      confirmed === 'no_terminal' ? 'Run it on a terminal and type "yes", or add --yes-risk if you are the approver.' : 'Run the command again and type "yes" when you mean it.');
  }
  const store = openStore(io, ctx, 'requirements');
  if (!store) return 1;
  const record = { projectId: map.projectId, approver: who, approvalId: newId(io, 'requirements-approval'), at: now, requirementsDigest: report.digest };
  store.append({ type: 'requirements.approved', runId: 'requirements', data: { ...record, approvalMac: keyed.signer.sign(requirementsApprovalPayload(record)) } });
  io.stdout.write(`approved: requirements ${shortDigest(report.digest)} by ${who} at ${now} (${record.approvalId})\n`);
  return 0;
}
