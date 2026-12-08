import { PERMISSION_MODES } from '../../adapters/claude-code/index.ts';
import type { PermissionMode } from '../../adapters/claude-code/index.ts';
import { runDry } from '../../gate0/dry.ts';
import { runLive } from '../../gate0/live.ts';
import { writeReport } from '../../gate0/report.ts';
import { confirmAction } from '../confirm.ts';
import { join } from 'node:path';
import type { ChecklistItem, Gate0Config } from '../../gate0/types.ts';
import { loadPolicy } from '../../project/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { findRepoRoot } from '../repo.ts';

export const usage = [
  'usage: arcfactory gate0 [--arcstack-version <pin>] [--plugin-dir <dir>] [--arcstack-command "<text>"] [--claude-command <cmd>]',
  '                        [--permission-mode <mode>] [--restricted] [--max-turns <n>] [--max-budget-usd <n>] [--timeout-ms <n>]',
  '       arcfactory gate0 --live --yes-risk [--yes] [--out <dir>] [--arcstack-log-dir <dir>] [--keep-fixture] [same options]',
  '',
  'Gate 0 asks whether the real Claude Code and arcStack pair can honour the bridge and its side-effect controls.',
  'Default (dry): checks "claude --version", "claude --help" flags, the owner-supplied arcStack pin and plugin, Git, worktrees and sh.',
  '  It makes NO model call and cannot pass Gate 0.',
  '--live --yes-risk: runs the real checklist against a generated FICTIONAL repository with the real adapter. It WILL call the model',
  '  (cost on your Claude account); only fictional fixture content is sent. Needs a typed "yes" on a terminal, or --yes.',
  '  The evidence report (Markdown and JSON, secrets masked) goes to --out (default ./gate0-evidence/). Exit 0 only if every item PASSED.',
  'arcFactory knows nothing about arcStack beyond the PRD: the pin, the plugin, and how a role is started are yours to supply.',
].join('\n');

const OPTIONS = {
  live: { type: 'boolean' }, 'yes-risk': { type: 'boolean' }, yes: { type: 'boolean' }, out: { type: 'string' }, json: { type: 'boolean' },
  'claude-command': { type: 'string' }, 'arcstack-version': { type: 'string' }, 'plugin-dir': { type: 'string' },
  'arcstack-command': { type: 'string' }, 'arcstack-log-dir': { type: 'string' }, 'permission-mode': { type: 'string' },
  'max-turns': { type: 'string' }, 'max-budget-usd': { type: 'string' }, 'timeout-ms': { type: 'string' }, 'keep-fixture': { type: 'boolean' }, restricted: { type: 'boolean' },
} as const;

const positive = (s: string | undefined): number | undefined | null => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function renderChecklist(title: string, preface: string[], items: ChecklistItem[]): string {
  const out = [title, ...preface, ''];
  for (const i of items) {
    out.push(`[${i.status}] ${i.id}: ${i.message}`);
    if (i.repair) out.push(`  ${i.status === 'unknown' ? 'to resolve' : 'repair'}: ${i.repair}`);
  }
  const blocked = items.filter((i) => i.status === 'blocked').length;
  const unknown = items.filter((i) => i.status === 'unknown').length;
  out.push('', `Blocked: ${blocked}. Unknown: ${unknown}.`);
  return `${out.join('\n')}\n`;
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage);
  if (typeof p === 'number') return p;
  const v = p.values;
  const mode = v['permission-mode'];
  if (mode !== undefined && !(PERMISSION_MODES as readonly string[]).includes(mode)) {
    return usageError(io, `--permission-mode must be one of ${PERMISSION_MODES.join('|')}`, usage);
  }
  const maxTurns = positive(v['max-turns']);
  const maxBudget = positive(v['max-budget-usd']);
  const timeoutMs = positive(v['timeout-ms']);
  if (maxTurns === null || maxBudget === null || timeoutMs === null) return usageError(io, '--max-turns, --max-budget-usd and --timeout-ms must be positive numbers', usage);
  if (v['yes-risk'] === true && v.live !== true) return usageError(io, '--yes-risk only applies to --live', usage);
  if (v.live === true && v['yes-risk'] !== true) return usageError(io, '--live calls the real model and needs --yes-risk', usage);

  const repoRoot = (await findRepoRoot(io)) ?? io.cwd;
  const recipe = loadPolicy(repoRoot);
  const pin = v['arcstack-version'] ?? (recipe.ok ? recipe.value.arcstackVersion : undefined);
  const cfg: Gate0Config = {
    claudeCommand: v['claude-command'] ?? 'claude',
    ...(pin !== undefined ? { arcstackVersion: pin, arcstackVersionSource: v['arcstack-version'] !== undefined ? '--arcstack-version' : '.arcfactory/project.json' } : {}),
    ...(v['plugin-dir'] !== undefined ? { pluginDir: v['plugin-dir'] } : {}),
    ...(v['arcstack-command'] !== undefined ? { arcstackCommand: v['arcstack-command'] } : {}),
    ...(v['arcstack-log-dir'] !== undefined ? { arcstackLogDir: v['arcstack-log-dir'] } : {}),
    ...(mode !== undefined ? { permissionMode: mode as PermissionMode } : {}),
    ...(v.restricted === true ? { restricted: true } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(maxBudget !== undefined ? { maxBudgetUsd: maxBudget } : {}),
    timeoutMs: timeoutMs ?? 600_000,
  };

  if (v.live === true) return live(cfg, v, io);
  const dry = await runDry(cfg, { cwd: repoRoot, env: io.env, platform: io.platform, ...(io.probes ? { probes: io.probes } : {}) });
  io.stdout.write(renderChecklist('ARCFACTORY GATE 0 CHECKLIST (dry run)', [
    'No model call was made. A dry run cannot pass Gate 0: it only shows whether the live run can start.',
  ], dry.items));
  const blocked = dry.items.find((i) => i.status === 'blocked');
  if (!blocked) return 0;
  return reportFailure(io, { error: `gate0 found a blocked prerequisite: ${blocked.id}`, stage: 'gate0', workChanged: 'no', next: blocked.repair ?? blocked.message });
}

const NOTICE = [
  'GATE 0 LIVE RUN: THIS WILL CALL THE REAL MODEL',
  'It starts the real Claude Code ("claude -p") for at least three role calls (planner, maker, checker), billed to your Claude account.',
  'Only a generated FICTIONAL repository and fixed role prompts are sent. Nothing from your repositories, and no credential from your environment, is sent by arcFactory.',
  'Credentials (git, cloud, tokens) are scrubbed from the environment given to claude; claude uses its own stored login.',
  'One call is a forced bad invocation that should fail before any model work.',
];

async function live(cfg: Gate0Config, v: Record<string, string | boolean | undefined>, io: Io): Promise<number> {
  const out = typeof v['out'] === 'string' ? v['out'] : join(io.cwd, 'gate0-evidence');
  const confirmed = await confirmAction(io, [...NOTICE, `Evidence will be written to ${out} (never into tracked docs unless you name that path).`], { yes: v['yes'] === true, question: 'Call the real model now?' });
  if (confirmed !== 'confirmed') {
    return reportFailure(io, {
      error: confirmed === 'no_terminal' ? 'a live Gate 0 run needs a person to confirm it' : 'the live Gate 0 run was declined', stage: 'gate0', workChanged: 'no',
      next: confirmed === 'no_terminal' ? 'Run it on a terminal and type "yes", or add --yes: arcfactory gate0 --live --yes-risk --yes.' : 'Run "arcfactory gate0 --live --yes-risk" again and type "yes" when you mean it.',
    });
  }
  const report = await runLive(cfg, {
    cwd: io.cwd, env: io.env, platform: io.platform, clock: io.clock, ...(io.probes ? { probes: io.probes } : {}),
    keepFixture: v['keep-fixture'] === true, onFixtureKept: (root) => io.stdout.write(`Fixture kept at ${root}\n`),
  });
  const written = writeReport(report, out);
  io.stdout.write(`\nGATE 0 LIVE RESULT: ${report.overall}\n`);
  for (const i of report.items) io.stdout.write(`(${i.id}) ${i.verdict}: ${i.title}\n    ${i.reason}\n`);
  io.stdout.write(`\nEvidence: ${written.markdown}\n          ${written.json}\n`);
  io.stdout.write('This covers only the versions in the report and a fictional repository.\n');
  if (report.overall === 'PASS') return 0;
  const first = report.items.find((i) => i.verdict !== 'PASS')!;
  return reportFailure(io, { error: `Gate 0 item (${first.id}) ${first.verdict}: ${first.reason}`, stage: 'gate0', workChanged: 'no', next: 'Read the evidence report, then give Richard the FAIL reasons: the answer is a narrower adapter or an arcStack change (PRD s1), not a retry.' });
}
