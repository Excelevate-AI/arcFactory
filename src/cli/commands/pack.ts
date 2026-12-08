import { join } from 'node:path';
import { sliceNeighbourhood } from '../../lens/pack.ts';
import { readMap } from '../../plan/index.ts';
import { PACK_BUDGET, PACK_ROLES, buildPack, candidateOf, expandSection, gatherInputs, latestRunOf, repairOf, requirementsSource } from '../../pack/index.ts';
import type { PackRole } from '../../pack/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { failureText, reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject, readEvents } from '../project.ts';
import { verifiedApprovals } from '../approvals.ts';
import { requirementsEvidenceFor } from '../requirementsGate.ts';
import { MAP_FILE } from './plan.ts';

export const usage = [
  'usage: arcfactory pack <sliceId> [--role maker|checker|repair] [--bytes N] [--section <id>] [--json]',
  '',
  'A read-only preview of exactly what a role would be handed for this slice in the current state: the budgeted brief ("slice pack"), then a size report.',
  'It writes no file, no state directory and no event, and makes no model or network call.',
  `--bytes N sets the budget (${PACK_BUDGET.min} to ${PACK_BUDGET.max}; default is contextBudgetBytes in .arcfactory/project.json, else ${PACK_BUDGET.default}).`,
  '--section <id> prints one section in full, including one the budget left out.',
  'The checker preview needs a captured candidate and the repair preview a requested repair in the slice\'s latest run; otherwise there is nothing to preview.',
  'The size is in bytes. The token figure is a rough heuristic (bytes / 4) that differs by model; it is not a billing figure.',
  'Exit 0: shown. Exit 2: pack_budget_too_small (the binding sections do not fit; the error names the minimum). Exit 1: error.',
].join('\n');

const tokens = (bytes: number): number => Math.ceil(bytes / 4);

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { role: { type: 'string' }, bytes: { type: 'string' }, section: { type: 'string' }, json: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const sliceId = p.positionals[0];
  if (!sliceId || p.positionals.length > 1) return usageError(io, 'pack needs exactly one slice id (see "arcfactory status")', usage);
  const role = p.values.role ?? 'maker';
  if (!(PACK_ROLES as readonly string[]).includes(role)) return usageError(io, `--role must be one of ${PACK_ROLES.join(', ')}`, usage);
  const packRole = role as PackRole;

  const ctx = await loadProject(io, 'pack');
  if (!ctx) return 1;
  const budget = budgetFrom(p.values.bytes, ctx.policy.contextBudgetBytes);
  if (typeof budget === 'string') return reportFailure(io, { error: budget, stage: 'pack', workChanged: 'no', next: `Pass --bytes with a whole number from ${PACK_BUDGET.min} to ${PACK_BUDGET.max}, or fix contextBudgetBytes in .arcfactory/project.json.` });
  const mapResult = await readMap(ctx.repoRoot);
  if (!mapResult.ok) return reportFailure(io, { error: mapResult.errors.join('; '), stage: 'pack', workChanged: 'no', next: `Create or fix ${MAP_FILE} ("arcfactory start", then "arcfactory plan validate").` });
  const map = mapResult.value;
  if (!map.slices.some((s) => s.id === sliceId)) {
    return reportFailure(io, { error: `slice ${sliceId} is not in ${MAP_FILE} (slices: ${map.slices.map((s) => s.id).join(', ')})`, stage: 'pack', workChanged: 'no', next: 'Run "arcfactory status" to see the slices.' });
  }
  const events = readEvents(io, ctx, 'pack');
  if (!events) return 1;

  // The state the role would see: the slice's latest run decides the candidate and the repair request; no run means a first attempt.
  const runId = latestRunOf(events, sliceId);
  const candidate = runId ? candidateOf(events, runId, sliceId) : null;
  const repair = runId ? repairOf(events, runId, sliceId) : null;
  if (packRole === 'checker' && !candidate) {
    return reportFailure(io, { error: `there is no captured candidate for slice ${sliceId}, so there is no checker pack to preview`, stage: 'pack', workChanged: 'no', next: `Run "arcfactory run ${sliceId}" first, or preview the maker pack: arcfactory pack ${sliceId}.` });
  }
  if (packRole === 'repair' && !repair) {
    return reportFailure(io, { error: `no repair has been requested for slice ${sliceId}, so there is no repair pack to preview`, stage: 'pack', workChanged: 'no', next: `Preview the maker pack instead: arcfactory pack ${sliceId}.` });
  }
  const evidence = map.requirements ? requirementsEvidenceFor(ctx, map, verifiedApprovals(ctx, events, null)) : undefined;
  const sliceScope = map.slices.find((s) => s.id === sliceId)?.allowedPaths ?? [];
  const lens = sliceNeighbourhood(ctx.repoRoot, join(ctx.stateDir, 'lens', 'index.json'), sliceScope);
  const gathered = gatherInputs({
    map, policy: ctx.policy, events, sliceId, role: packRole, requirements: requirementsSource(evidence, map, ctx.repoRoot),
    ...(lens.state === 'ok' ? { neighbourhood: { source: lens.source, text: lens.text } } : {}),
    ...(runId && packRole === 'repair' ? { run: { runId, attempt: (candidate?.attempt ?? 1) + 1 } } : {}),
    ...(packRole === 'checker' && candidate ? { candidate: { base: candidate.base, head: candidate.head, changedPaths: candidate.changedPaths }, guard: { flagged: false, paths: [], weakened: [], reviewPaths: [] } } : {}),
    ...(packRole === 'repair' ? { repair } : {}),
  });
  if (!gathered.ok) return reportFailure(io, { error: gathered.errors.join('; '), stage: 'pack', workChanged: 'no', next: 'Run "arcfactory plan validate" and fix what it lists.' });

  const section = p.values.section;
  if (section === 'neighbourhood' && lens.state !== 'ok') {
    const why = lens.state === 'not_built' ? 'lens not built (run "arcfactory lens build" to index the code; the pack is complete without it)'
      : lens.state === 'unusable' ? `the saved lens index cannot be used (${lens.reason}); run "arcfactory lens build"` : lens.reason;
    io.stdout.write(p.values.json ? `${JSON.stringify({ role: packRole, sliceId, section, included: false, reason: why }, null, 2)}\n` : `neighbourhood: not in this pack: ${why}\n`);
    return 0;
  }
  if (section !== undefined) {
    const full = expandSection(gathered.value, packRole, section);
    if (!full.ok) return reportFailure(io, { error: full.errors.join('; '), stage: 'pack', workChanged: 'no', next: 'Pick one of the section ids listed above, or run "arcfactory pack" without --section to see them.' });
    io.stdout.write(p.values.json ? `${JSON.stringify({ role: packRole, sliceId, section, bytes: Buffer.byteLength(full.value, 'utf8'), text: full.value }, null, 2)}\n` : `${full.value}\n`);
    return 0;
  }

  const built = buildPack(gathered.value, { role: packRole, bytes: budget });
  if (!built.ok) {
    const minimum = built.shortfall?.minimum;
    if (built.code === 'pack_budget_too_small') {
      if (p.values.json) io.stdout.write(`${JSON.stringify({ ok: false, code: built.code, role: packRole, sliceId, error: built.errors.join('; '), shortfall: built.shortfall }, null, 2)}\n`);
      io.stderr.write(failureText({
        error: built.errors.join('; '), stage: 'pack', workChanged: 'no',
        next: minimum !== undefined && minimum <= PACK_BUDGET.max ? `Raise contextBudgetBytes in .arcfactory/project.json to at least ${minimum}, or preview with --bytes ${minimum}.` : 'Shorten the slice text, its acceptance items or its checks in the map.',
      }));
      return 2;
    }
    return reportFailure(io, { error: built.errors.join('; '), stage: 'pack', workChanged: 'no', next: `Pass --bytes with a whole number from ${PACK_BUDGET.min} to ${PACK_BUDGET.max}.` });
  }
  const pack = built.value;
  if (p.values.json) {
    io.stdout.write(`${JSON.stringify({
      ok: true, sliceId, role: pack.role, bytes: pack.bytes, budget: pack.budget, digest: pack.digest, sections: pack.sections, omitted: pack.omitted,
      approxTokens: { value: tokens(pack.bytes), basis: 'heuristic: bytes / 4; differs by model; not a billing figure' }, text: pack.text,
    }, null, 2)}\n`);
    return 0;
  }
  const lines = [
    '--- size report ---',
    `bytes: ${pack.bytes} of a ${pack.budget}-byte budget (UTF-8 bytes of the text above)`,
    `about ${tokens(pack.bytes)} tokens (heuristic: bytes/4, differs by model; not a billing figure)`,
    `digest: sha256 ${pack.digest}`,
    'sections:',
    ...pack.sections.map((s) => `  ${s.class.padEnd(8)} ${s.id.padEnd(14)} ${s.included ? `${String(s.bytes).padStart(6)} bytes  included` : `${String(s.bytes).padStart(6)} bytes  omitted`}  (${s.why})`),
    ...(pack.omitted.length > 0 ? ['omitted: ' + pack.omitted.map((o) => o.id).join(', '), `print one in full: arcfactory pack ${sliceId} --role ${packRole} --section <id>`] : ['omitted: none']),
    ...(packRole === 'checker' ? ['note: guard flags are decided when the checker is launched; this preview assumes none.'] : []),
  ];
  io.stdout.write(`${pack.text}\n${lines.join('\n')}\n`);
  return 0;
}

/** `--bytes`, else the recipe's `contextBudgetBytes`, else the default. A string is the problem, in words. */
function budgetFrom(flag: string | undefined, recipe: number | undefined): number | string {
  if (flag === undefined) return recipe ?? PACK_BUDGET.default;
  const n = /^\d{1,9}$/.test(flag) ? Number(flag) : Number.NaN;
  if (!Number.isInteger(n) || n < PACK_BUDGET.min || n > PACK_BUDGET.max) return `pack_budget_invalid: the budget must be a whole number of bytes from ${PACK_BUDGET.min} to ${PACK_BUDGET.max}, got "${flag.replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}"`;
  return n;
}
