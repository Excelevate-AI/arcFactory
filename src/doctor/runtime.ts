import type { DoctorItem, DoctorProbes } from './types.ts';
import { resolveCommand } from './resolve.ts';

const NODE_MIN = [22, 18] as const;
const GIT_MIN = [2, 30] as const;

/** First two numeric components of "v22.18.0" or "2.45.1.windows.1"; null when unparseable. */
function majorMinor(text: string): [number, number] | null {
  const m = /(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

const atLeast = (v: [number, number], min: readonly [number, number]) => v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);

export function nodeItem(probes: DoctorProbes): DoctorItem {
  const raw = probes.nodeVersion();
  const shown = raw.replace(/^v/, '');
  const v = majorMinor(raw);
  if (v && atLeast(v, NODE_MIN)) return { id: 'node', stage: 'runtime', status: 'ok', message: `Node ${shown}` };
  return {
    id: 'node', stage: 'runtime', status: 'blocked', message: `Node ${shown} is older than the required ${NODE_MIN.join('.')}.`,
    repair: `Install Node.js ${NODE_MIN.join('.')} or newer from https://nodejs.org and reopen the terminal.`,
  };
}

export async function gitItems(probes: DoctorProbes, cwd: string, env: Record<string, string | undefined>): Promise<DoctorItem[]> {
  const git = await probes.probeGit(cwd, env);
  const installRepair = `Install Git ${GIT_MIN.join('.')} or newer (on Windows, Git for Windows) and reopen the terminal.`;
  if (!git) {
    return [
      { id: 'git', stage: 'runtime', status: 'blocked', message: 'Git not found on PATH.', repair: installRepair },
      { id: 'git-repository', stage: 'runtime', status: 'warn', message: 'Git work tree not checked because Git is missing.' },
    ];
  }
  const v = majorMinor(git.version);
  let item: DoctorItem;
  if (!v || !atLeast(v, GIT_MIN)) {
    item = { id: 'git', stage: 'runtime', status: 'blocked', message: `Git ${git.version} is older than the required ${GIT_MIN.join('.')}.`, repair: installRepair };
  } else if (!git.worktree) {
    item = { id: 'git', stage: 'runtime', status: 'blocked', message: `Git ${git.version} does not support "git worktree".`, repair: installRepair };
  } else item = { id: 'git', stage: 'runtime', status: 'ok', message: `Git ${git.version}` };
  const repo: DoctorItem = git.inRepo
    ? { id: 'git-repository', stage: 'runtime', status: 'ok', message: 'The project directory is a Git work tree.' }
    : {
      id: 'git-repository', stage: 'runtime', status: 'blocked', message: 'The project directory is not a Git work tree.',
      repair: 'Run "git init" in the project directory (or open the repository root).',
    };
  return [item, repo];
}

export async function claudeItem(probes: DoctorProbes, env: Record<string, string | undefined>): Promise<{ item: DoctorItem; found: boolean }> {
  const claude = await probes.probeClaude(env);
  if (claude) return { found: true, item: { id: 'claude', stage: 'runtime', status: 'ok', message: `Claude Code ${claude.version}` } };
  return {
    found: false,
    item: {
      id: 'claude', stage: 'runtime', status: 'blocked', message: 'Claude Code CLI not found on PATH.',
      repair: 'Install Claude Code (https://claude.com/claude-code), then open a new terminal so "claude --version" works.',
    },
  };
}

/** `pin` is null when the recipe could not be read: compatibility then cannot be judged. */
export async function arcstackItem(
  probes: DoctorProbes, env: Record<string, string | undefined>, claudeFound: boolean, pin: string | null,
): Promise<DoctorItem> {
  if (!claudeFound) {
    return { id: 'arcstack', stage: 'runtime', status: 'warn', message: 'arcStack compatibility not checked because Claude Code is missing.' };
  }
  if (pin === null) {
    return {
      id: 'arcstack', stage: 'runtime', status: 'blocked', message: 'arcStack compatibility cannot be judged: the project recipe has no readable pin.',
      repair: 'Create or fix .arcfactory/project.json with an arcstackVersion pin (run "arcfactory start" if it is absent).',
    };
  }
  const installed = await probes.probeArcstackVersion(env);
  if (!installed) {
    return {
      id: 'arcstack', stage: 'runtime', status: 'blocked', message: 'arcStack plugin not found in Claude Code.',
      repair: `Install arcStack ${pin} in Claude Code (/plugin), then run doctor again.`,
    };
  }
  if (installed.version !== pin) {
    return {
      id: 'arcstack', stage: 'runtime', status: 'blocked', message: `arcStack ${installed.version} is installed but the project pins ${pin}.`,
      repair: `Install arcStack ${pin} in Claude Code, or change the arcstackVersion pin in .arcfactory/project.json after review.`,
    };
  }
  return { id: 'arcstack', stage: 'runtime', status: 'ok', message: `arcStack ${installed.version} matches the project pin.` };
}

export function nodeOnPathItem(env: Record<string, string | undefined>, platform: string, cwd: string): DoctorItem {
  const found = resolveCommand('node', cwd, { env, platform });
  if (found) return { id: 'node-on-path', stage: 'runtime', status: 'ok', message: `node is on PATH for arcStack hooks (${found}).` };
  return {
    id: 'node-on-path', stage: 'runtime', status: 'blocked', message: 'node is not on PATH, so arcStack hooks cannot run.',
    repair: 'Add the Node.js install directory to PATH; arcStack hooks run "node".',
  };
}

/** The workspace module installs a POSIX `sh` git hook; on Windows that needs the sh from Git for Windows. */
export async function shItem(probes: DoctorProbes, env: Record<string, string | undefined>): Promise<DoctorItem> {
  const sh = await probes.probeSh(env);
  if (sh) return { id: 'git-sh', stage: 'runner', status: 'ok', message: `sh found at ${sh}.` };
  return {
    id: 'git-sh', stage: 'runner', status: 'blocked', blocksMaker: true,
    message: 'No POSIX sh found; the workspace isolation hook needs the sh that ships with Git for Windows.',
    repair: 'Install Git for Windows (it includes sh) and reopen the terminal.',
  };
}
