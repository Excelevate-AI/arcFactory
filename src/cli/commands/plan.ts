import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { approvalRecordFor, approveMap, planApprovalState, promoteSpike, readMap, renderMapMarkdown, reviseMap, validateMap, writeMap } from '../../plan/index.ts';
import { planApprovalPayload } from '../../policy/index.ts';
import { checkRequirements } from '../../requirements/check.ts';
import { sanitize } from '../../packet/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { approverProblem } from '../approver.ts';
import { planApproveRepair, signerFor, verifiedApprovals } from '../approvals.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore, readEvents } from '../project.ts';

export const MAP_FILE = 'docs/arcfactory/map.json';

export const usage = [
  'usage: arcfactory plan validate [<file>]',
  '       arcfactory plan show',
  '       arcfactory plan approve --as "<Name>" [--yes]',
  '       arcfactory plan revise <file>',
  '       arcfactory plan promote-spike <spikeId> --evidence <path>... --map <file>',
  '',
  'validate also runs the requirements check when the map opts in to a requirements ledger (see "arcfactory requirements").',
  `The map lives at ${MAP_FILE}. approve records a named human's approval of the exact revision and content as a signed record in the private run log; it needs a typed "yes" on a terminal or --yes.`,
  `A maker launches only on that signed record: the "approval" block inside ${MAP_FILE} is display only and approves nothing.`,
  'Any change to outcome, acceptance, slices or gates creates a new revision and voids the earlier approval.',
  'promote-spike reads a NEW feature or product map (with acceptance checks, a "base: <rev>" constraint and slice paths that do not reuse the spike evidence),',
  'writes it unapproved at a higher revision and keeps the spike evidence untouched; a spike is never accepted as code, so the new map needs its own approval.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'validate') return validate(rest, io);
  if (sub === 'show') return show(rest, io);
  if (sub === 'approve') return approve(rest, io);
  if (sub === 'revise') return revise(rest, io);
  if (sub === 'promote-spike') return promote(rest, io);
  return usageError(io, sub ? `unknown plan command "${sub}"` : 'plan needs a command', usage);
}

async function loadMap(io: Io, repoRoot: string) {
  const map = await readMap(repoRoot);
  if (map.ok) return map.value;
  const missing = map.errors.some((e) => e.startsWith('map not found'));
  reportFailure(io, {
    error: missing ? `${MAP_FILE} not found` : `map is not valid: ${map.errors.join('; ')}`, stage: 'plan', workChanged: 'no',
    next: missing ? 'Run "arcfactory start" to write a brief proposal, then draft the map.' : `Fix the listed problems in ${MAP_FILE}, then run "arcfactory plan validate".`,
  });
  return null;
}

async function validate(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'plan');
  if (!ctx) return 1;
  const file = p.positionals[0];
  const path = file ? (isAbsolute(file) ? file : resolve(io.cwd, file)) : join(ctx.repoRoot, ...MAP_FILE.split('/'));
  const label = file ?? MAP_FILE;
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path, 'utf8')); } catch (e) {
    return reportFailure(io, { error: `${label} cannot be read as JSON: ${(e as Error).message}`, stage: 'plan', workChanged: 'no', next: `Check that ${label} exists and is valid JSON.` });
  }
  const valid = validateMap(raw);
  if (!valid.ok) {
    return reportFailure(io, { error: `map is not valid: ${valid.errors.join('; ')}`, stage: 'plan', workChanged: 'no', next: `Fix the listed problems in ${label}, then run "arcfactory plan validate" again.` });
  }
  const m = valid.value;
  // Opt-in requirements ledger: the same check `arcfactory requirements check` runs; a map that does not opt in prints exactly what it always did.
  const ledger = checkRequirements({ map: m, repoRoot: ctx.repoRoot, checks: ctx.policy.checks });
  if (ledger.used && !ledger.ok) {
    const n = ledger.problems.length;
    return reportFailure(io, { error: `the requirements ledger has ${n} problem${n === 1 ? '' : 's'}: ${ledger.problems.map((x) => x.message).join('; ')}`, stage: 'plan', workChanged: 'no', next: 'Run "arcfactory requirements check" for the exact repair of each problem, then "arcfactory plan validate" again.' });
  }
  io.stdout.write(`map valid: ${label} (revision ${m.revision}, ${m.slices.length} slice${m.slices.length === 1 ? '' : 's'}, size ${m.size})\n`);
  if (ledger.used && ledger.counts) io.stdout.write(`requirements ledger: ${ledger.counts.requirements} requirement${ledger.counts.requirements === 1 ? '' : 's'}, ${ledger.counts.covered} covered, ${ledger.counts.proved} proved (approval is separate: "arcfactory requirements approve")\n`);
  return 0;
}

async function show(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'plan');
  if (!ctx) return 1;
  const map = await loadMap(io, ctx.repoRoot);
  if (!map) return 1;
  io.stdout.write(renderMapMarkdown(map));
  // The Status line above shows the file's own `approval` block. Say plainly when no signed record backs it (N12).
  const events = readEvents(io, ctx, 'plan');
  if (!events) return 1;
  const state = planApprovalState(map, verifiedApprovals(ctx, events, null).planApprovals);
  if (map.approval !== null && !state.approved) io.stdout.write(`\nNOT APPROVED: ${state.reason}. ${planApproveRepair(map)}\n`);
  return 0;
}

async function approve(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { as: { type: 'string' }, yes: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const who = p.values.as?.trim();
  if (!who) return usageError(io, 'plan approve needs --as "<Name>": the named human approving this exact revision', usage);
  const ctx = await loadProject(io, 'plan');
  if (!ctx) return 1;
  const map = await loadMap(io, ctx.repoRoot);
  if (!map) return 1;
  const now = io.clock.now().toISOString();
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'plan', workChanged: 'no', next });

  const problem = approverProblem(who, now);
  if (problem) return refuse(problem, 'Run the command again with your own name in --as.');
  // The approval is the signed record, not the block in map.json (N12). A crash can leave the block without its record
  // (map.json is written first, the signed record last): the plan is then NOT approved, and re-running as the same approver
  // completes it with the same approval id and time, once. A record that exists for this exact content makes this a repeat.
  const events = readEvents(io, ctx, 'plan');
  if (!events) return 1;
  const records = verifiedApprovals(ctx, events, null).planApprovals;
  const block = map.approval !== null && map.approval.planRevision === map.revision && map.approval.approver === who ? map.approval : null;
  const completing = block !== null && !planApprovalState(map, records).approved && !records.some((r) => r.approvalId === block.approvalId);
  const grant = completing ? { approver: who, at: block.at, approvalId: block.approvalId } : { approver: who, at: now, approvalId: newId(io, 'plan-approval') };
  const trial = completing ? { ok: true as const, value: map } : approveMap(map, grant, records);
  if (!trial.ok) return refuse(trial.errors.join('; '), 'Fix the problem above (an owner named on a slice must approve; a changed map needs "arcfactory plan validate").');

  // The key is checked before anything is shown or written: no key (or one init did not record) stops the approval with nothing recorded.
  const keyed = await signerFor(io, ctx, 'plan');
  if (!keyed) return 1;
  const owners = [...new Set(map.slices.map((s) => s.owner))];
  const confirmed = await confirmAction(io, [
    completing ? `Sign the approval of plan revision ${map.revision} of ${map.projectId} by ${who} that ${MAP_FILE} already names (an interrupted approval, or an older arcFactory's; the signed record is what is missing).` : `Approve plan revision ${map.revision} of ${map.projectId} as ${who}.`,
    `Owners named on this map: ${owners.join(', ')}.`,
    `Outcome: ${map.outcome}`,
    `Slices: ${map.slices.map((s) => s.id).join(', ')}. A later change creates a new revision and voids this approval.`,
    keyed.line,
  ], { yes: p.values.yes === true, question: `Approve revision ${map.revision}?` });
  if (confirmed !== 'confirmed') {
    return refuse(`approval of revision ${map.revision} was not confirmed; nothing was recorded`,
      confirmed === 'no_terminal' ? 'Run it on a terminal and type "yes", or add --yes if you are the approver.' : 'Run the command again and type "yes" when you mean it.');
  }
  const signer = keyed.signer;
  const warnings: string[] = [];
  const written = await writeMap(ctx.repoRoot, trial.value, { onWarning: (w) => warnings.push(w), ...(io.crashAt ? { crashAt: io.crashAt } : {}) });
  if (!written.ok) return reportFailure(io, { error: `approval not written: ${written.errors.join('; ')}`, stage: 'plan', workChanged: 'unknown', next: `Check ${MAP_FILE}, then run "arcfactory plan show".` });
  io.crashAt?.('plan.approved:before-record');
  const store = openStore(io, ctx, 'plan');
  const record = approvalRecordFor(trial.value, grant);
  // Signed like every other human approval, over the whole record including the digest of the map content approved. This
  // record, not the block in map.json, is what lets a maker launch (`plan.planApprovalState`).
  store?.append({ type: 'plan.approved', runId: `plan-r${map.revision}`, data: { ...record, approvalMac: signer.sign(planApprovalPayload(record)) } });
  io.stdout.write(`${completing ? 'completed' : 'approved'}: revision ${map.revision} by ${who} at ${grant.at}\n`);
  for (const w of warnings) io.stderr.write(`warning: ${sanitize(w)}\n`);
  return 0;
}

async function revise(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  const file = p.positionals[0];
  if (!file) return usageError(io, 'plan revise needs the proposed map file', usage);
  const ctx = await loadProject(io, 'plan');
  if (!ctx) return 1;
  const current = await loadMap(io, ctx.repoRoot);
  if (!current) return 1;
  let raw: unknown;
  try { raw = JSON.parse(await readFile(isAbsolute(file) ? file : resolve(io.cwd, file), 'utf8')); } catch (e) {
    return reportFailure(io, { error: `${file} cannot be read as JSON: ${(e as Error).message}`, stage: 'plan', workChanged: 'no', next: `Check that ${file} exists and is valid JSON.` });
  }
  const proposed = validateMap(raw);
  if (!proposed.ok) {
    return reportFailure(io, { error: `proposed map is not valid: ${proposed.errors.join('; ')}`, stage: 'plan', workChanged: 'no', next: `Fix the listed problems in ${file}.` });
  }
  const now = io.clock.now().toISOString();
  const { map, impact } = reviseMap(current, proposed.value, { at: now });
  if (impact.changedFields.length === 0) {
    io.stdout.write(`no material change; revision stays ${current.revision}\n`);
    return 0;
  }
  const written = await writeMap(ctx.repoRoot, map, { onWarning: (w) => io.stderr.write(`warning: ${sanitize(w)}\n`) });
  if (!written.ok) return reportFailure(io, { error: `revision not written: ${written.errors.join('; ')}`, stage: 'plan', workChanged: 'no', next: `Check ${MAP_FILE}, then run "arcfactory plan validate".` });
  const lines = [
    `plan revised: revision ${current.revision} -> ${map.revision}`,
    `changed: ${impact.changedFields.join(', ')}`,
    `affected slices: ${impact.affectedSliceIds.join(', ') || 'none'}`,
    `affected acceptance: ${impact.affectedAcceptanceIds.join(', ') || 'none'}`,
  ];
  if (impact.invalidatesApproval) {
    lines.push(`approval of revision ${current.revision} is void: revision ${map.revision} needs the owner's approval ("arcfactory plan approve --as <Name>").`);
    openStore(io, ctx, 'plan')?.append({ type: 'plan.invalidated', runId: `plan-r${map.revision}`, data: { from: current.revision, to: map.revision, changed: impact.changedFields } });
  }
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function promote(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { evidence: { type: 'string', multiple: true }, map: { type: 'string' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const [spikeId, ...extra] = p.positionals;
  const evidence = (p.values.evidence as unknown as string[] | undefined) ?? [];
  if (!spikeId || extra.length > 0) return usageError(io, 'plan promote-spike needs a spike id (and nothing else after it)', usage);
  if (evidence.length === 0) return usageError(io, 'plan promote-spike needs at least one --evidence <path>: the disposable proof the promotion preserves', usage);
  if (!p.values.map) return usageError(io, 'plan promote-spike needs --map <file>: the proposed new feature or product map', usage);
  const ctx = await loadProject(io, 'plan');
  if (!ctx) return 1;
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'plan', workChanged: 'no', next });
  for (const e of evidence) {
    const abs = resolve(ctx.repoRoot, e);
    const rel = relative(ctx.repoRoot, abs);
    if (isAbsolute(e) || rel === '' || rel.startsWith('..') || isAbsolute(rel)) return refuse(`spike evidence "${e}" must be a path inside the repository`, 'Name the spike evidence by its repo-relative path.');
    if (!existsSync(abs)) return refuse(`spike evidence "${e}" does not exist in the repository`, 'Commit or restore the spike evidence first: promotion preserves it, it cannot invent it.');
  }
  let raw: unknown;
  try { raw = JSON.parse(await readFile(resolve(io.cwd, p.values.map), 'utf8')); } catch (e) {
    return refuse(`${p.values.map} cannot be read as JSON: ${(e as Error).message}`, `Check that ${p.values.map} exists and is valid JSON.`);
  }
  const proposed = validateMap(raw);
  if (!proposed.ok) return refuse(`proposed map is not valid: ${proposed.errors.join('; ')}`, `Fix the listed problems in ${p.values.map}.`);
  const current = await readMap(ctx.repoRoot);
  if (current.ok && proposed.value.revision <= current.value.revision) {
    return refuse(`the promoted map's revision ${proposed.value.revision} must be higher than the current revision ${current.value.revision}, so no earlier approval can carry over`, `Set "revision" in ${p.values.map} above ${current.value.revision}.`);
  }
  const promoted = promoteSpike({ id: spikeId, evidencePaths: evidence }, proposed.value);
  if (!promoted.ok) return refuse(`promotion refused: ${promoted.errors.join('; ')}`, `Fix the listed problems in ${p.values.map}, then run the command again; nothing was written.`);
  const written = await writeMap(ctx.repoRoot, promoted.value, { onWarning: (w) => io.stderr.write(`warning: ${sanitize(w)}\n`) });
  if (!written.ok) return reportFailure(io, { error: `promoted map not written: ${written.errors.join('; ')}`, stage: 'plan', workChanged: 'unknown', next: `Check ${MAP_FILE}, then run "arcfactory plan show".` });
  openStore(io, ctx, 'plan')?.append({
    type: 'plan.proposed', runId: `plan-r${promoted.value.revision}`,
    data: { revision: promoted.value.revision, promotedFrom: spikeId, evidence, size: promoted.value.size },
  });
  io.stdout.write([
    `promoted spike ${sanitize(spikeId)} to a ${promoted.value.size} map: revision ${promoted.value.revision}, NOT approved`,
    `spike evidence kept, never accepted as code: ${evidence.map((e) => sanitize(e)).join(', ')}`,
    `a new approval is required: arcfactory plan approve --as "<Name>" (nothing builds from the spike, and no maker runs until then)`,
    '',
  ].join('\n'));
  return 0;
}
