import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { readMap } from '../../plan/index.ts';
import { judgeSuiteApprovalPayload } from '../../policy/index.ts';
import { sanitize } from '../../packet/index.ts';
import { buildSuite, listSuiteIds, loadSuite, reviewWarnings, suiteDir, suiteRequirements, writeSuite } from '../../judge/index.ts';
import { describeJudgeSuite, gatherJudgeSuite } from '../../judge/evidence.ts';
import { screenDrafts } from '../../judge/drafts.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { approverProblem } from '../approver.ts';
import { signerFor, verifiedApprovals } from '../approvals.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore, readEvents } from '../project.ts';

export const usage = [
  'usage: arcfactory judge add <suiteId> --from <file.json> (--regression | --no-regression) [--replace]',
  '       arcfactory judge list',
  '       arcfactory judge show <suiteId>',
  '       arcfactory judge approve <suiteId> --as "<Name>"',
  '',
  'A judge check ("kind": "judge", "judge": { "suiteId": "<id>" } in .arcfactory/project.json) runs HIDDEN tests against exactly the committed candidate head in an',
  'offline container room. The tests live in the private state directory, outside the repository; the maker never sees them.',
  '  add      reads { "tests": [ { "id", "requirement", "filename", "content" } ] } from a file OUTSIDE the repository, screens every test (no network, process spawn,',
  '           file-system escape, reading secrets, weak assertions) and stores the suite. --regression says every test must FAIL on an empty workspace; the judge then',
  '           ends as could_not_check ("does not discriminate") if one passes there. The choice is required. A stored suite is write-once unless --replace.',
  '  list     the stored suites and whether each is approved.',
  '  show     one suite: digest, requirement labels, approval state. It never prints test content.',
  '  approve  a named owner signs the exact suite digest. It needs a terminal and a typed "yes"; there is no --yes-risk and no way to approve without a terminal.',
  '           Changing any byte of the suite voids the approval. The judge refuses an unapproved or changed suite.',
  'What this proves: the owner approved these exact hidden tests and labels. It does not prove the tests are good, and a pass does not prove more than they exercise.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'add') return add(rest, io);
  if (sub === 'list') return list(rest, io);
  if (sub === 'show') return show(rest, io);
  if (sub === 'approve') return approve(rest, io);
  return usageError(io, sub ? `unknown judge command "${sub}"` : 'judge needs a command', usage);
}

const t = (s: string): string => sanitize(s);
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

const inside = (root: string, p: string): boolean => {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

async function add(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { from: { type: 'string' }, regression: { type: 'boolean' }, 'no-regression': { type: 'boolean' }, replace: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const suiteId = p.positionals[0];
  if (!suiteId || p.positionals.length > 1) return usageError(io, 'judge add needs exactly one <suiteId>', usage);
  if (!p.values.from) return usageError(io, 'judge add needs --from <file.json>', usage);
  if (p.values.regression === true && p.values['no-regression'] === true) return usageError(io, 'give --regression or --no-regression, not both', usage);
  if (p.values.regression !== true && p.values['no-regression'] !== true) return usageError(io, 'judge add needs an explicit --regression or --no-regression (does every test have to fail on an empty workspace?)', usage);
  const ctx = await loadProject(io, 'judge');
  if (!ctx) return 1;
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'judge', workChanged: 'no', next });
  // The tests must come from outside the repository: a copy inside it is a copy the maker (and every pack, lens and packet) can read.
  const source = resolve(io.cwd, p.values.from);
  let real: string;
  try { real = realpathSync(source); } catch (e) { return refuse(`cannot read ${t(source)}: ${(e as Error).message}`, 'Give the path of a JSON file you wrote outside the repository.'); }
  let repoReal = ctx.repoRoot;
  try { repoReal = realpathSync(ctx.repoRoot); } catch { /* keep the given root */ }
  if (inside(repoReal, real) || inside(ctx.repoRoot, source)) {
    return refuse(`${t(source)} is inside the repository; hidden tests must never be in it`, 'Move the file outside the repository (and delete the copy you made there, and any commit of it), then run the command again.');
  }
  let raw: string;
  try {
    const st = lstatSync(real);
    if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return refuse(`${t(source)} must be a regular file under ${MAX_SOURCE_BYTES} bytes`, 'Give a JSON file of the tests.');
    raw = readFileSync(real, 'utf8');
  } catch (e) { return refuse(`cannot read ${t(source)}: ${(e as Error).message}`, 'Give the path of a JSON file you wrote outside the repository.'); }
  let json: unknown;
  try { json = JSON.parse(raw); } catch (e) { return refuse(`${t(source)} is not valid JSON: ${(e as Error).message}`, 'Fix the file.'); }
  const body = Array.isArray(json) ? { tests: json } : json;
  const tests = typeof body === 'object' && body !== null ? (body as { tests?: unknown }).tests : undefined;
  const built = buildSuite({ suiteId, regression: p.values.regression === true, tests });
  if (!built.ok) return refuse(`the suite was refused: ${built.errors.map(t).join('; ')}`, 'Fix the listed tests in the file and run the command again; nothing was stored.');
  const written = writeSuite(ctx.stateDir, built.value, p.values.replace === true ? { replace: true } : {});
  if (!written.ok) return refuse(written.errors.map(t).join('; '), 'Pick another suite id, or add --replace to store different content under this id (the old approval then no longer applies).');
  const m = built.value.manifest;
  const notes = reviewWarnings(screenDrafts({ tests }).drafts);
  io.stdout.write([
    `stored suite ${m.suiteId}: ${m.tests.length} test${m.tests.length === 1 ? '' : 's'} labelled ${suiteRequirements(built.value).join(', ')}; ${m.regression ? 'regression suite (each test must fail on an empty workspace)' : 'not a regression suite'}.`,
    `digest ${m.digest}`,
    `location: ${t(suiteDir(ctx.stateDir, m.suiteId))} (private state, outside the repository)`,
    ...notes.map((n) => `note: ${t(n)}`),
    `It is NOT approved. Review it, then run: arcfactory judge approve ${m.suiteId} --as "<Name>"`,
  ].join('\n') + '\n');
  return 0;
}

async function list(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'judge');
  if (!ctx) return 1;
  const events = readEvents(io, ctx, 'judge');
  if (!events) return 1;
  const ledger = verifiedApprovals(ctx, events, null);
  const ids = listSuiteIds(ctx.stateDir);
  if (ids.length === 0) { io.stdout.write('No hidden suites are stored for this project. Add one with "arcfactory judge add".\n'); return 0; }
  for (const suiteId of ids) io.stdout.write(`${t(describeJudgeSuite(gatherJudgeSuite({ stateDir: ctx.stateDir, projectId: ctx.policy.projectId, suiteId, ledger })))}\n`);
  return 0;
}

async function show(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  const suiteId = p.positionals[0];
  if (!suiteId || p.positionals.length > 1) return usageError(io, 'judge show needs exactly one <suiteId>', usage);
  const ctx = await loadProject(io, 'judge');
  if (!ctx) return 1;
  const events = readEvents(io, ctx, 'judge');
  if (!events) return 1;
  const ledger = verifiedApprovals(ctx, events, null);
  const ev = gatherJudgeSuite({ stateDir: ctx.stateDir, projectId: ctx.policy.projectId, suiteId, ledger });
  const out = [t(describeJudgeSuite(ev))];
  if (ev.state !== 'unreadable') {
    const loaded = loadSuite(ctx.stateDir, suiteId);
    if (loaded.ok) {
      const per = new Map<string, number>();
      for (const x of loaded.value.manifest.tests) per.set(x.requirement, (per.get(x.requirement) ?? 0) + 1);
      out.push(...[...per].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, n]) => `  ${id}: ${n} hidden test${n === 1 ? '' : 's'}`));
      out.push(`  location: ${t(suiteDir(ctx.stateDir, suiteId))} (test content is never printed here)`);
    }
  }
  io.stdout.write(`${out.join('\n')}\n`);
  return ev.state === 'unreadable' ? 2 : 0;
}

async function approve(args: string[], io: Io): Promise<number> {
  // No --yes-risk here on purpose: approving hidden tests is the one act that makes a judge pass count, so it needs a person at a terminal.
  const p = parseOrUsage(args, { as: { type: 'string' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const suiteId = p.positionals[0];
  if (!suiteId || p.positionals.length > 1) return usageError(io, 'judge approve needs exactly one <suiteId>', usage);
  const who = p.values.as?.trim();
  if (!who) return usageError(io, 'judge approve needs --as "<Name>": the named human approving these exact hidden tests', usage);
  const ctx = await loadProject(io, 'judge');
  if (!ctx) return 1;
  const now = io.clock.now().toISOString();
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'judge', workChanged: 'no', next });
  const problem = approverProblem(who, now);
  if (problem) return refuse(problem, 'Run the command again with your own name in --as.');
  const map = await readMap(ctx.repoRoot);
  if (!map.ok) return refuse(`the project map is not readable (${map.errors.join('; ')}), so the owners who may approve are not known`, 'Fix docs/arcfactory/map.json, then run the command again.');
  const owners = [...new Set(map.value.slices.map((s) => s.owner))];
  if (!owners.includes(who)) return refuse(`approver "${who}" is not a named owner of this map (owners: ${owners.join(', ')})`, 'Run the command again as one of the owners named on a slice.');
  const loaded = loadSuite(ctx.stateDir, suiteId);
  if (!loaded.ok) return refuse(`suite ${t(suiteId)} cannot be used: ${loaded.errors.map(t).join('; ')}`, 'Add it with "arcfactory judge add".');
  const suite = loaded.value;
  const events = readEvents(io, ctx, 'judge');
  if (!events) return 1;
  const ledger = verifiedApprovals(ctx, events, null);
  const already = ledger.judgeSuiteApprovals.find((r) => r.projectId === ctx.policy.projectId && r.suiteId === suiteId && r.suiteDigest === suite.manifest.digest);
  if (already) return refuse(`suite ${suiteId} (digest ${suite.manifest.digest.slice(0, 12)}) is already approved by ${already.approver} (${already.approvalId})`, 'Nothing to do: add different content first if you mean to change the suite.');
  const keyed = await signerFor(io, ctx, 'judge');
  if (!keyed) return 1;
  const m = suite.manifest;
  const rows = m.tests.map((x) => `  ${x.requirement}  ${x.id}  ${x.filename}  sha256 ${x.sha256.slice(0, 12)}`);
  const confirmed = await confirmAction(io, [
    `Approve hidden suite ${m.suiteId} of ${ctx.policy.projectId} as ${who}.`,
    `Digest ${m.digest}. A change to any byte of any test, any label, or the regression mark voids this approval.`,
    `${m.tests.length} test${m.tests.length === 1 ? '' : 's'}, labelled ${suiteRequirements(suite).join(', ')}; ${m.regression ? 'regression suite' : 'not a regression suite'}:`,
    ...rows.map(t),
    `Review the files before you confirm: ${t(suiteDir(ctx.stateDir, suiteId))}`,
    'This approves THESE tests and labels so that a judge pass on a candidate counts as evidence. It does not prove the tests are good.',
    `Owners named on this map: ${owners.join(', ')}.`,
    keyed.line,
  ], { yes: false, question: 'Approve the hidden suite?' });
  if (confirmed !== 'confirmed') {
    return refuse('approval of the hidden suite was not confirmed; nothing was recorded',
      confirmed === 'no_terminal' ? 'Hidden suites can only be approved on a terminal: run it there and type "yes". There is no flag that skips this.' : 'Run the command again and type "yes" when you mean it.');
  }
  const store = openStore(io, ctx, 'judge');
  if (!store) return 1;
  const record = { projectId: ctx.policy.projectId, suiteId, suiteDigest: m.digest, approver: who, approvalId: newId(io, 'judge-suite-approval'), at: now };
  store.append({ type: 'judge.suite.approved', runId: 'judge', data: { ...record, approvalMac: keyed.signer.sign(judgeSuiteApprovalPayload(record)) } });
  io.stdout.write(`approved: hidden suite ${suiteId} ${m.digest.slice(0, 12)} by ${who} at ${now} (${record.approvalId})\n`);
  return 0;
}
