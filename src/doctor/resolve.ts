import { statSync } from 'node:fs';
import { delimiter as hostDelimiter, isAbsolute, join, resolve } from 'node:path';

export interface ResolveEnv { env: Record<string, string | undefined>; platform: string }

const WIN_DEFAULT_EXT = '.COM;.EXE;.BAT;.CMD';

function isFile(p: string, win: boolean): boolean {
  try {
    const st = statSync(p);
    return st.isFile() && (win || (st.mode & 0o111) !== 0);
  } catch { return false; }
}

/** Case-insensitive env lookup: Windows spells it `Path`. */
function envOf(env: Record<string, string | undefined>, name: string, win: boolean): string | undefined {
  if (!win) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Find the file a command name would run: PATH search (with PATHEXT on Windows) for a bare name,
 * or a direct check relative to `cwd` for anything that contains a path separator.
 */
export function resolveCommand(command: string, cwd: string, ctx: ResolveEnv): string | null {
  const win = ctx.platform === 'win32';
  const exts = win ? (envOf(ctx.env, 'PATHEXT', true) ?? WIN_DEFAULT_EXT).split(';').filter(Boolean) : [''];
  const withExt = (base: string): string[] => {
    const hasExt = win && /\.[A-Za-z0-9]+$/.test(command);
    return win ? [...(hasExt ? [base] : []), ...exts.map((e) => base + e.toLowerCase()), ...exts.map((e) => base + e)] : [base];
  };
  const hasSeparator = command.includes('/') || command.includes('\\');
  if (hasSeparator) {
    const base = isAbsolute(command) ? command : resolve(cwd, command);
    return withExt(base).find((p) => isFile(p, win)) ?? null;
  }
  const dirs = (envOf(ctx.env, 'PATH', win) ?? '').split(win ? ';' : hostDelimiter).filter(Boolean);
  for (const dir of dirs) {
    const hit = withExt(join(dir, command)).find((p) => isFile(p, win));
    if (hit) return hit;
  }
  return null;
}
