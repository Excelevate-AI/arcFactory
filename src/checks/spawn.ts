import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

/** What to hand to `child_process.spawn` (always with `shell: false`). */
export interface SpawnPlan {
  command: string;
  args: string[];
  /** Set when `args` already carry the exact Windows command line (cmd.exe /s /c "..."). */
  windowsVerbatimArguments?: boolean;
}

export interface SpawnContext {
  platform: string;
  env: Record<string, string | undefined>;
  /** Overrides env PATHEXT. */
  pathExt?: string;
  /** Injected file-existence probe; defaults to a real stat. */
  exists?: (path: string) => boolean;
  /** Base for relative commands that contain a path separator. */
  cwd?: string;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
// cmd.exe metacharacters and expansions that survive double quotes, plus anything that could end the line.
// Rejected, never escaped: a quoting bug would be an injection.
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[&|<>^%!"\x00-\x1f]/;

function realExists(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

function envOf(env: SpawnContext['env'], name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function resolveWindows(command: string, ctx: SpawnContext): string | null {
  const exists = ctx.exists ?? realExists;
  const exts = (ctx.pathExt ?? envOf(ctx.env, 'PATHEXT') ?? DEFAULT_PATHEXT).split(';').filter(Boolean);
  const hasExt = /\.[A-Za-z0-9]+$/.test(command);
  const candidates = (base: string): string[] => [...(hasExt ? [base] : []), ...exts.map((e) => base + e.toLowerCase()), ...exts.map((e) => base + e)];
  if (command.includes('/') || command.includes('\\')) {
    const base = win32.isAbsolute(command) ? command : win32.resolve(ctx.cwd ?? '.', command);
    return candidates(base).find(exists) ?? null;
  }
  for (const dir of (envOf(ctx.env, 'PATH') ?? '').split(';').filter(Boolean)) {
    const hit = candidates(win32.join(dir, command)).find(exists);
    if (hit) return hit;
  }
  return null;
}

/**
 * Pure: decide how to start `command args` on this platform without a shell string.
 * Node cannot spawn `.cmd`/`.bat` with `shell: false` on Windows (EINVAL), so for those only the command
 * runs as `cmd.exe /d /s /c "<every token double-quoted>"`. Any argument that could be interpreted by cmd.exe
 * is refused with an error rather than escaped. Everything else is spawned directly, unchanged.
 */
export function resolveSpawn(command: string, args: readonly string[], ctx: SpawnContext): Result<SpawnPlan> {
  const direct: SpawnPlan = { command, args: [...args] };
  if (ctx.platform !== 'win32') return ok(direct);
  const found = resolveWindows(command, ctx);
  if (found === null || !/\.(?:cmd|bat)$/i.test(found)) return ok(direct);

  const errors: string[] = [];
  if (FORBIDDEN.test(found)) errors.push(`command path "${found}" contains a character cmd.exe would interpret`);
  args.forEach((a, i) => {
    if (FORBIDDEN.test(a)) errors.push(`argument ${i + 1} contains a character cmd.exe would interpret (one of & | < > ^ % ! " or a control character) and cannot be passed to ${posix.basename(found.replaceAll('\\', '/'))}`);
    else if (a.endsWith('\\')) errors.push(`argument ${i + 1} ends with a backslash, which cmd.exe quoting cannot represent safely`);
  });
  if (errors.length > 0) return fail(...errors);

  const line = [found, ...args].map((t) => `"${t}"`).join(' ');
  const comSpec = envOf(ctx.env, 'ComSpec') ?? 'cmd.exe';
  return ok({ command: comSpec, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true });
}


/**
 * Merge environments. Windows names are case-insensitive, so a later `PATH` must replace an inherited `Path` instead of
 * sitting beside it (the child, and `resolveSpawn`, would see whichever they find first).
 */
export function mergeEnv(base: NodeJS.ProcessEnv, over: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...base };
  if (process.platform === 'win32') {
    for (const k of Object.keys(over)) for (const have of Object.keys(out)) if (have !== k && have.toUpperCase() === k.toUpperCase()) delete out[have];
  }
  return { ...out, ...over };
}
