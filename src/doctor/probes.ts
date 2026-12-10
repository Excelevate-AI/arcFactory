import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCommand } from './resolve.ts';
import type { DoctorProbes } from './types.ts';

type Env = Record<string, string | undefined>;
interface Ran { ok: boolean; code: string | number | undefined; out: string }

/** execFile with an argument array and no shell. Never rejects: callers read `ok`, `code` and the combined output. */
function run(command: string, args: string[], opts: { cwd?: string; env: Env }): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, timeout: 15_000, windowsHide: true, shell: false }, (err, stdout, stderr) => {
      const code = err ? (err as NodeJS.ErrnoException).code ?? (err as { status?: number }).status : 0;
      resolve({ ok: !err, code, out: `${stdout}${stderr}` });
    });
  });
}

/**
 * Run the Claude Code CLI. A Windows npm install exposes `claude.cmd`, which cannot be spawned without a shell, so
 * for that one fixed command line (no user input) the command interpreter is invoked explicitly.
 */
async function runClaude(args: string[], env: Env): Promise<Ran> {
  const direct = await run('claude', args, { env });
  if (direct.ok || process.platform !== 'win32' || (direct.code !== 'ENOENT' && direct.code !== 'EINVAL')) return direct;
  return run(env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', ['claude', ...args].join(' ')], { env });
}

const VERSION = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)/;

export const defaultProbes: DoctorProbes = {
  nodeVersion: () => process.version,

  async probeGit(cwd, env) {
    const v = await run('git', ['--version'], { cwd, env });
    if (!v.ok) return null;
    const version = /git version (\S+)/.exec(v.out)?.[1];
    if (!version) return null;
    const wt = await run('git', ['worktree', 'list'], { cwd, env });
    const unknownSubcommand = /not a git command|unknown subcommand/i.test(wt.out);
    return { version, worktree: !unknownSubcommand, inRepo: wt.ok };
  },

  async probeClaude(env) {
    const r = await runClaude(['--version'], env);
    const version = r.ok ? VERSION.exec(r.out)?.[1] : undefined;
    return version ? { version } : null;
  },

  async probeArcstackVersion(env) {
    const r = await runClaude(['plugin', 'list'], env);
    if (!r.ok) return null;
    // `estack` is the pre-rename plugin name; ADR-002 keeps it accepted until installed projects migrate.
    for (const line of r.out.split(/\r?\n/)) {
      if (!/\b(?:arcstack|estack)\b/i.test(line)) continue;
      const version = VERSION.exec(line)?.[1];
      if (version) return { version };
    }
    return null;
  },

  async probeSh(env) {
    const platform = process.platform;
    const onPath = resolveCommand('sh', process.cwd(), { env, platform });
    if (onPath) return onPath;
    // Git for Windows keeps its own sh beside git even when it is not on PATH.
    for (const root of [env['ProgramFiles'], env['ProgramW6432'], env['LOCALAPPDATA'] && join(env['LOCALAPPDATA'], 'Programs')]) {
      if (!root) continue;
      const p = join(root, 'Git', 'usr', 'bin', 'sh.exe');
      if (existsSync(p)) return p;
    }
    return null;
  },

  async probeDocker(env) {
    const r = await run('docker', ['version', '--format', '{{.Server.Version}}'], { env });
    const version = r.ok ? /^\s*(\S+)\s*$/.exec(r.out)?.[1] : undefined;
    return version ? { version } : null;
  },

  async probeDockerImage(image, env) {
    // An argument array and no shell; "--" keeps an image reference from being read as a flag.
    const r = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', '--', image], { env });
    return r.ok;
  },
};
