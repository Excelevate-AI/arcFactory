import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FACTORY_JOBS, SIZE_ORDER } from '../../domain/types.ts';
import type { Job, ProjectMap, Size } from '../../domain/types.ts';
import { invokeRole } from '../../bridge/index.ts';
import type { Invocation, RoleRunner } from '../../bridge/index.ts';
import { sha256Hex } from '../../domain/digest.ts';
import { buildBrief, validateMap, writeMap } from '../../plan/index.ts';
import { classifyRisk, raiseSize } from '../../policy/index.ts';
import { initProject, loadPolicy, POLICY_FILE } from '../../project/index.ts';
import { gitRun } from '../../workspace/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore } from '../project.ts';
import { requireRepo } from '../repo.ts';
import { resolveRunner } from '../runner.ts';
import { MAP_FILE } from './plan.ts';

export const BRIEF_JSON = 'docs/arcfactory/brief.json';
export const BRIEF_MD = 'docs/arcfactory/brief.md';

export const usage = [
  'usage: arcfactory start "<plain-language goal>" --done "<observable result>" [options]',
  '',
  '  --done <text>         definition of done; repeat for several (required)',
  '  --constraint <text>   a constraint; repeat for several',
  '  --assume <text>       an assumption you are making; recorded with you as its source',
  '  --job <job> --size <size>   the route you state (build|fix|restructure|improve; spike|feature|product)',
  '  --planner             ask the configured arcStack planner for the route and size (one read-only role call);',
  '                        it can raise a size, never lower one the owner or the risk rules set',
  '  --slice-paths <a,b>   allowed paths for a one-slice proposal map (feature size only)',
  '  --checks <id,id>      configured check ids that observe the result',
  '  --owner <Name>        slice owner (default: git user.name)',
  '  --project <id> --arcstack <version>   create .arcfactory/project.json first when it is absent',
  '',
  `Writes a brief proposal (${BRIEF_JSON}) and never invents a plan. Makes no model or network call unless --planner is given.`,
].join('\n');

const OPTIONS = {
  done: { type: 'string', multiple: true }, constraint: { type: 'string', multiple: true }, assume: { type: 'string', multiple: true },
  job: { type: 'string' }, size: { type: 'string' }, 'slice-paths': { type: 'string' }, checks: { type: 'string' }, owner: { type: 'string' },
  project: { type: 'string' }, arcstack: { type: 'string' }, planner: { type: 'boolean' },
} as const;

const list = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);
const csv = (v: string | undefined): string[] => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

type Route =
  | { status: 'unresolved'; source: 'unresolved'; reason: string }
  | { status: 'stated'; job: Job; size: Size; source: 'owner' | 'planner'; raisedFrom?: Size; triggers?: string[] };

type PlannerAnswer = { ok: true; job: Job; size: Size } | { ok: false; reason: string };

/** One read-only planner/discover call. Whatever comes back is untrusted: any problem becomes a reason, never a route. */
async function askPlanner(
  runner: RoleRunner, o: { briefRef: Invocation['briefRef']; job: Job; size: Size; inputRevision: string; pinned: string; timeoutMs?: number; invocationId: string },
): Promise<PlannerAnswer> {
  const invocation: Invocation = {
    schemaVersion: 1, invocationId: o.invocationId, job: o.job, size: o.size, briefRef: o.briefRef, role: 'planner', stage: 'discover',
    allowedTools: ['Read', 'Grep', 'Glob'], allowedPaths: [], inputRevision: o.inputRevision,
    policy: { allowRepoLog: false, allowPush: false, allowPr: false }, pinnedArcstackVersion: o.pinned,
  };
  const out = await invokeRole(runner, invocation, { pinnedVersion: o.pinned, ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) });
  if (!out.ok) return { ok: false, reason: `planner blocked (${out.blocked.kind}): ${out.blocked.reason}` };
  const r = out.result;
  if (r.status !== 'ok') return { ok: false, reason: `planner reported ${r.status}: ${r.blockedReason ?? 'no reason given'}` };
  if (!r.route) return { ok: false, reason: 'planner returned no route' };
  if (!(FACTORY_JOBS as readonly string[]).includes(r.route.job)) {
    return { ok: false, reason: `planner routed to "${r.route.job}", which is not an arcFactory build job (${FACTORY_JOBS.join(', ')})` };
  }
  return { ok: true, job: r.route.job, size: r.route.size };
}

function writeNew(repoRoot: string, rel: string, text: string): void {
  const path = join(repoRoot, ...rel.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { flag: 'wx' });
}

function briefMarkdown(b: { goal: string; constraints: string[]; definitionOfDone: string[]; assumptions: { text: string; source: string }[] }, route: string): string {
  const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`) : ['- none']);
  return [
    '# Brief proposal', '', `**Goal:** ${b.goal}`, '', `**Route:** ${route}`, '',
    '## Constraints', '', ...bullets(b.constraints), '',
    '## Definition of done', '', ...bullets(b.definitionOfDone), '',
    '## Assumptions and their sources', '', ...bullets(b.assumptions.map((a) => `${a.text} [source: ${a.source}]`)), '',
    'This is a proposal. It is not a plan: no project map exists until an owner drafts and approves one.', '',
  ].join('\n');
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage, true);
  if (typeof p === 'number') return p;
  const v = p.values as Record<string, unknown>;
  const goal = p.positionals.join(' ').trim();
  if (goal === '') return usageError(io, 'start needs the goal in plain language, in quotes', usage);
  const job = v['job'] as string | undefined;
  const sizeFlag = v['size'] as string | undefined;
  if ((job === undefined) !== (sizeFlag === undefined)) return usageError(io, 'state the route with both --job and --size, or neither', usage);
  if (job !== undefined && !(FACTORY_JOBS as readonly string[]).includes(job)) return usageError(io, `--job must be one of ${FACTORY_JOBS.join(', ')}`, usage);
  if (sizeFlag !== undefined && !(SIZE_ORDER as readonly string[]).includes(sizeFlag)) return usageError(io, `--size must be one of ${SIZE_ORDER.join(', ')}`, usage);

  const brief = buildBrief({
    goal, constraints: list(v['constraint']), definitionOfDone: list(v['done']),
    assumptions: list(v['assume']).map((text) => ({ text, source: 'owner, --assume' })),
  });
  if (!brief.ok) {
    io.stdout.write(`${brief.errors.map((e) => `waiting: ${e}`).join('\n')}\nRe-run with --done "<observable result>" (repeat --done for several).\n`);
    return 2;
  }

  const repoRoot = await requireRepo(io, 'start');
  if (!repoRoot) return 1;
  const out: string[] = [];
  if (!loadPolicy(repoRoot).ok && !existsSync(join(repoRoot, ...POLICY_FILE.split('/'))) && v['project'] && v['arcstack']) {
    const made = initProject(repoRoot, { projectId: v['project'] as string, arcstackVersion: v['arcstack'] as string });
    if (!made.ok) return reportFailure(io, { error: `recipe not created: ${made.errors.join('; ')}`, stage: 'start', workChanged: 'no', next: 'Pass a pinned version such as --arcstack 1.2.3 and a non-empty --project id.' });
    out.push(...made.value.created.map((f) => `created: ${f}`));
  }
  const ctx = await loadProject(io, 'start');
  if (!ctx) return 1;
  if (existsSync(join(repoRoot, ...BRIEF_JSON.split('/')))) {
    return reportFailure(io, { error: `${BRIEF_JSON} already exists; start never overwrites`, stage: 'start', workChanged: 'no', next: `Edit ${BRIEF_JSON} yourself, or move it aside and run "arcfactory start" again.` });
  }

  // Route: what the owner stated and/or the planner answered, raised (never lowered) by the risk rules. Nothing is guessed.
  const text = [goal, ...brief.value.constraints, ...brief.value.definitionOfDone].join('\n');
  const ownerSize = sizeFlag as Size | undefined;
  const ownerJob = job as Job | undefined;
  let planned: PlannerAnswer | null = null;
  if (v['planner']) {
    const resolved = resolveRunner(io, ctx, 'start');
    if (!resolved) return 1;
    const floor = classifyRisk({ text, requestedSize: ownerSize ?? 'spike', ...(ownerJob ? { job: ownerJob } : {}) });
    const id = io.ids?.next('invocation') ?? newId(io, 'invocation');
    const briefText = `${JSON.stringify({
      goal: brief.value.goal, constraints: brief.value.constraints, definitionOfDone: brief.value.definitionOfDone,
      assumptions: brief.value.assumptions, statedRoute: ownerJob && ownerSize ? { job: ownerJob, size: ownerSize } : null, riskFloor: floor.size,
    }, null, 2)}\n`;
    const briefPath = join(ctx.stateDir, 'briefs', `start-${id}-planner.json`);
    mkdirSync(dirname(briefPath), { recursive: true });
    writeFileSync(briefPath, briefText, 'utf8');
    const head = (await gitRun(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
    planned = await askPlanner(resolved.runner, {
      briefRef: { path: briefPath, digest: sha256Hex(briefText) }, job: ownerJob ?? 'build', size: floor.size, inputRevision: head || 'unborn',
      pinned: ctx.policy.arcstackVersion, invocationId: id, ...(ctx.policy.runner?.timeoutMs !== undefined ? { timeoutMs: ctx.policy.runner.timeoutMs } : {}),
    });
  }
  let route: Route;
  let routeLine: string;
  if (ownerJob !== undefined && ownerSize !== undefined) {
    const plannerSize = planned?.ok ? planned.size : undefined;
    const requested = plannerSize ? raiseSize(ownerSize, plannerSize) : ownerSize;
    const risk = classifyRisk({ text, requestedSize: requested, job: ownerJob });
    const byPlanner = plannerSize !== undefined && requested !== ownerSize;
    route = { status: 'stated', job: ownerJob, size: risk.size, source: byPlanner ? 'planner' : 'owner', ...(risk.raisedFrom ? { raisedFrom: risk.raisedFrom, triggers: risk.triggers } : {}) };
    routeLine = byPlanner ? `Route: ${ownerJob}, size ${risk.size} (owner size ${ownerSize}, raised by the planner${risk.raisedFrom ? `, then by the risk rules: ${risk.triggers.join('; ')}` : ''})`
      : risk.raisedFrom ? `Route: ${ownerJob}, size ${risk.size} (stated size ${risk.raisedFrom}, raised: ${risk.triggers.join('; ')})`
      : `Route: ${ownerJob}, size ${risk.size} (stated by the owner)`;
  } else if (planned?.ok) {
    const risk = classifyRisk({ text, requestedSize: planned.size, job: planned.job });
    route = { status: 'stated', job: planned.job, size: risk.size, source: 'planner', ...(risk.raisedFrom ? { raisedFrom: risk.raisedFrom, triggers: risk.triggers } : {}) };
    routeLine = risk.raisedFrom
      ? `Route: ${planned.job}, size ${risk.size} (planner size ${risk.raisedFrom}, raised: ${risk.triggers.join('; ')})`
      : `Route: ${planned.job}, size ${risk.size} (from the arcStack planner)`;
  } else {
    const reason = planned && !planned.ok ? planned.reason : 'no route was stated: pass --job and --size, or resolve it with the pinned arcStack planner';
    route = { status: 'unresolved', source: 'unresolved', reason };
    const floor = classifyRisk({ text, requestedSize: 'spike' });
    routeLine = `Route: unresolved (${reason})`;
    if (floor.triggers.length > 0) routeLine += `\nRisk floor: size ${floor.size} or higher (${floor.triggers.join('; ')})`;
  }

  // Plan everything that can be refused before anything is written.
  const mapExists = existsSync(join(repoRoot, ...MAP_FILE.split('/')));
  let pendingMap: ProjectMap | null = null;
  if (route.status === 'stated' && route.size === 'feature' && v['slice-paths'] && v['checks'] && !mapExists) {
    const known = new Set(ctx.policy.checks.map((c) => c.id));
    const checks = csv(v['checks'] as string);
    const unknown = checks.find((c) => !known.has(c));
    if (unknown) {
      return reportFailure(io, { error: `check "${unknown}" is not configured in ${POLICY_FILE}`, stage: 'start', workChanged: 'no', next: `Add the check to ${POLICY_FILE} or use one of: ${[...known].join(', ') || '(none configured)'}.` });
    }
    const owner = (v['owner'] as string | undefined)?.trim() || (await gitRun(repoRoot, ['config', 'user.name'])).stdout.trim();
    if (owner === '') return usageError(io, '--owner <Name> is required when git user.name is not set', usage);
    const done = brief.value.definitionOfDone;
    const draft: ProjectMap = {
      projectId: ctx.policy.projectId, revision: 1, job: route.job, size: route.size, outcome: brief.value.goal,
      constraints: brief.value.constraints, trustBoundaries: [],
      acceptance: done.map((t, i) => ({ id: `AC-${i + 1}`, text: t, checkIds: checks })),
      slices: [{
        id: 'S1', title: brief.value.goal, goal: brief.value.goal, dependsOn: [], acceptanceIds: done.map((_, i) => `AC-${i + 1}`),
        allowedPaths: csv(v['slice-paths'] as string), allowedData: [], checkIds: checks, owner,
      }],
      approval: null,
    };
    const valid = validateMap(draft);
    if (!valid.ok) return reportFailure(io, { error: `proposal map is not valid: ${valid.errors.join('; ')}`, stage: 'start', workChanged: 'no', next: 'Fix the flags above, or draft the map by hand.' });
    pendingMap = valid.value;
  }

  const assumptions = brief.value.assumptions;
  const doc = {
    schema: 'arcfactory.brief/1', goal: brief.value.goal, constraints: brief.value.constraints, definitionOfDone: brief.value.definitionOfDone,
    assumptions, route, createdAt: io.clock.now().toISOString(),
  };
  writeNew(repoRoot, BRIEF_JSON, `${JSON.stringify(doc, null, 2)}\n`);
  writeNew(repoRoot, BRIEF_MD, briefMarkdown(brief.value, routeLine.replace(/\n/g, '; ')));
  const store = openStore(io, ctx, 'start');
  const runId = `start-${newId(io, 'brief')}`;
  for (const a of assumptions) store?.append({ type: 'assumption.recorded', runId, data: { text: a.text, source: a.source } });

  out.push(`brief proposal written: ${BRIEF_JSON}, ${BRIEF_MD}`, `Goal: ${brief.value.goal}`, routeLine);
  for (const a of assumptions) out.push(`assumption: ${a.text} [source: ${a.source}]`);
  out.push('', 'No plan was invented: no project map exists yet.');

  if (route.status === 'unresolved') {
    out.push('Size is not resolved, so a map is required before any maker runs: draft docs/arcfactory/map.json, then "arcfactory plan validate".');
    if (v['slice-paths']) out.push('No map written: the route is unresolved, so pass --job and --size to draft a one-slice proposal.');
  } else if (route.size === 'product') {
    out.push("Product work needs a reviewed project map and the owner's plan approval before any maker runs: draft docs/arcfactory/map.json, \"arcfactory plan validate\", then \"arcfactory plan approve --as <Name>\".");
  } else if (route.size === 'spike') {
    out.push('A spike is disposable proof. It cannot become production code; promote it with a new feature brief and map.');
  } else if (!v['slice-paths'] || !v['checks']) {
    out.push('Feature size: add --slice-paths and --checks to draft a one-slice proposal, or write docs/arcfactory/map.json yourself.');
  } else if (mapExists) {
    out.push(`preserved: ${MAP_FILE} (already existed, left unchanged)`);
  } else if (pendingMap) {
    const written = await writeMap(repoRoot, pendingMap);
    if (!written.ok) return reportFailure(io, { error: `proposal map not written: ${written.errors.join('; ')}`, stage: 'start', workChanged: 'yes', next: `The brief was written. Check ${MAP_FILE}.` });
    out.push(`proposal map written: ${MAP_FILE} (revision 1, one slice S1, not approved)`, `Slice owner: ${pendingMap.slices[0]!.owner}. Next: "arcfactory plan validate", then "arcfactory plan approve --as ${pendingMap.slices[0]!.owner}" if you agree.`);
  }
  io.stdout.write(`${out.join('\n')}\n`);
  return 0;
}
