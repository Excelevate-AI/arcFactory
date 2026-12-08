import { existsSync, statSync } from 'node:fs';
import { FLAG_NEEDS, parseHelpFlags } from '../adapters/claude-code/index.ts';
import { defaultProbes } from '../doctor/probes.ts';
import type { DoctorProbes } from '../doctor/index.ts';
import { runCapture } from './capture.ts';
import type { ChecklistItem, Env, Gate0Config } from './types.ts';

export interface DryContext { cwd: string; env: Env; platform: string; probes?: Partial<DoctorProbes> }

export interface DryResult {
  items: ChecklistItem[];
  /** `claude --version` output, trimmed; undefined when claude could not be run. */
  claudeVersion?: string;
  /** Flags the help listed that the adapter needs. */
  confirmedFlags: string[];
  missingFlags: string[];
  /** `git --version` value, when found. */
  gitVersion?: string;
}

const VERSION_REPAIR = 'Install Claude Code (https://claude.com/claude-code), open a new terminal, and check that "claude --version" prints a version. If it is installed under another name, pass --claude-command <path>.';

/**
 * Local checks only: `claude --version`, `claude --help`, `claude plugin list` (through the existing probe), git and sh.
 * Never starts a role and never sends a prompt, so it cannot call a model.
 */
export async function runDry(cfg: Gate0Config, ctx: DryContext): Promise<DryResult> {
  const items: ChecklistItem[] = [];
  const probes = { ...defaultProbes, ...ctx.probes };
  const result: DryResult = { items, confirmedFlags: [], missingFlags: [] };

  const ver = await runCapture(cfg.claudeCommand, ['--version'], { env: ctx.env, platform: ctx.platform });
  const versionText = ver.ok ? ver.stdout.trim() : '';
  if (versionText) {
    result.claudeVersion = versionText;
    items.push({ id: 'claude', status: 'ok', message: `claude --version printed "${versionText}"` });
  } else {
    items.push({
      id: 'claude', status: 'blocked',
      message: ver.refused ? `${cfg.claudeCommand} cannot be started safely: ${ver.refused}` : `${cfg.claudeCommand} did not run ("claude --version" exited ${String(ver.code)}).`,
      repair: VERSION_REPAIR,
    });
  }

  if (result.claudeVersion) {
    const help = await runCapture(cfg.claudeCommand, ['--help'], { env: ctx.env, platform: ctx.platform });
    if (!help.ok) {
      items.push({ id: 'claude-help', status: 'blocked', message: '"claude --help" did not run, so no flag can be confirmed.', repair: VERSION_REPAIR });
    } else {
      const listed = parseHelpFlags(`${help.stdout}\n${help.stderr}`);
      for (const need of FLAG_NEEDS) {
        const configured = need.required || (need.option === '--plugin-dir' && cfg.pluginDir !== undefined)
          || (need.option === '--max-turns' && cfg.maxTurns !== undefined) || (need.option === '--max-budget-usd' && cfg.maxBudgetUsd !== undefined) || (need.option === '--restricted' && cfg.restricted === true);
        const alias = need.flag === '--print' ? '-p' : undefined;
        const found = listed.has(need.flag) || (alias !== undefined && listed.has(alias));
        if (found) {
          result.confirmedFlags.push(need.flag);
          items.push({ id: `flag ${need.flag}`, status: 'ok', message: 'CONFIRMED in "claude --help"' });
        } else {
          result.missingFlags.push(need.flag);
          items.push(configured
            ? {
              id: `flag ${need.flag}`, status: 'blocked', message: 'MISSING from "claude --help"',
              repair: `Update Claude Code to a version whose --help lists ${need.flag} (${need.why}), or ask Richard for a narrower adapter.`,
            }
            : { id: `flag ${need.flag}`, status: 'unknown', message: `MISSING from "claude --help"; unused unless you pass ${need.option ?? need.flag}`, repair: `Only matters if you set ${need.option ?? need.flag}.` });
        }
      }
    }
    for (const [id, what] of UNCONFIRMABLE) {
      items.push({ id, status: 'unknown', message: `${what} is not stated by "claude --help"; only a live run can show it.`, repair: 'Resolved by the live checklist: arcfactory gate0 --live --yes-risk.' });
    }
  } else {
    items.push({ id: 'flags', status: 'unknown', message: 'Flags not checked because claude did not run.', repair: VERSION_REPAIR });
  }

  items.push(...(await arcstackItems(cfg, ctx, probes, Boolean(result.claudeVersion))));

  const git = await probes.probeGit(ctx.cwd, ctx.env);
  if (!git) {
    items.push({ id: 'git', status: 'blocked', message: 'Git not found on PATH.', repair: 'Install Git 2.30 or newer (on Windows, Git for Windows) and reopen the terminal.' });
  } else {
    result.gitVersion = git.version;
    items.push({ id: 'git', status: 'ok', message: `Git ${git.version}` });
    items.push(git.worktree
      ? { id: 'git-worktree', status: 'ok', message: '"git worktree" is available.' }
      : { id: 'git-worktree', status: 'blocked', message: `Git ${git.version} does not support "git worktree".`, repair: 'Install Git 2.30 or newer.' });
  }
  const sh = await probes.probeSh(ctx.env);
  items.push(sh
    ? { id: 'sh', status: 'ok', message: `sh found at ${sh}.` }
    : { id: 'sh', status: 'blocked', message: 'No POSIX sh found; the worktree isolation hooks need it.', repair: 'Install Git for Windows (it includes sh) and reopen the terminal.' });
  return result;
}

/** Things `claude --help` cannot tell us. They stay `unknown` until a live run observes them. */
const UNCONFIRMABLE: ReadonlyArray<readonly [string, string]> = [
  ['prompt-on-stdin', 'Whether -p reads the role prompt from stdin'],
  ['result-envelope', 'The shape of the --output-format json result (where the result text and session id sit)'],
  ['permission-semantics', 'What --permission-mode dontAsk and --permission-prompts none deny in practice'],
  ['path-scoping', 'Any per-path restriction of Edit/Write (only cwd and the permission mode confine a role)'],
];

async function arcstackItems(cfg: Gate0Config, ctx: DryContext, probes: DoctorProbes, claudeFound: boolean): Promise<ChecklistItem[]> {
  const items: ChecklistItem[] = [];
  const pin = cfg.arcstackVersion;
  items.push(pin
    ? { id: 'arcstack-pin', status: 'ok', message: `arcStack pinned to ${pin} (${cfg.arcstackVersionSource ?? 'owner supplied'}).` }
    : {
      id: 'arcstack-pin', status: 'blocked', message: 'No arcStack version is pinned. arcFactory does not know which version to test.',
      repair: 'Pass the version the owner pinned: arcfactory gate0 --arcstack-version <version> (or set arcstackVersion in .arcfactory/project.json).',
    });

  if (cfg.pluginDir !== undefined) {
    const there = existsSync(cfg.pluginDir) && statSync(cfg.pluginDir).isDirectory();
    items.push(there
      ? { id: 'arcstack-plugin', status: 'unknown', message: `Plugin directory ${cfg.pluginDir} exists and is loaded per call; its version is not read, so the pin is the owner's claim.`, repair: 'Install the pinned plugin so its version can be read ("claude plugin list"), or accept that Gate 0 cannot verify the pin for a directory load.' }
      : { id: 'arcstack-plugin', status: 'blocked', message: `Plugin directory ${cfg.pluginDir} does not exist.`, repair: 'Pass --plugin-dir <an existing arcStack plugin directory>, or install the plugin and omit the flag.' });
  } else if (!claudeFound) {
    items.push({ id: 'arcstack-plugin', status: 'unknown', message: 'Plugin not checked because claude did not run.', repair: VERSION_REPAIR });
  } else {
    const installed = await probes.probeArcstackVersion(ctx.env);
    if (!installed) {
      items.push({ id: 'arcstack-plugin', status: 'blocked', message: 'No arcStack plugin was found by "claude plugin list".', repair: 'Install the pinned arcStack plugin using the install command the owner supplies, then run this again.' });
    } else if (pin && installed.version !== pin) {
      items.push({ id: 'arcstack-plugin', status: 'blocked', message: `arcStack ${installed.version} is installed but the pin is ${pin}.`, repair: `Install arcStack ${pin}, or change the pin after the owner reviews it.` });
    } else {
      items.push({ id: 'arcstack-plugin', status: 'ok', message: `arcStack ${installed.version} is installed${pin ? ' and matches the pin' : ''}.` });
    }
  }

  items.push(cfg.arcstackCommand
    ? { id: 'arcstack-command', status: 'ok', message: `Owner-supplied role start text: ${JSON.stringify(cfg.arcstackCommand)}` }
    : {
      id: 'arcstack-command', status: 'unknown',
      message: 'No command for starting an arcStack role non-interactively was supplied; roles get the prompt alone.',
      repair: 'Ask the owner how a role is invoked non-interactively, then pass it with --arcstack-command "<text>".',
    });
  return items;
}
