import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

export const SKILL_NAME = 'arcfactory';
export const SKILL_MARKER_PREFIX = '<!-- arcfactory:skill:managed';

/** The skill text is a file in this repository, read relative to this module: it works from a checkout with no build step. */
export const BUNDLED_SKILL_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', SKILL_NAME, 'SKILL.md');

/** Front matter must carry the skill's name and a non-empty one-line description, and the file must carry our marker line. */
export function validateSkillText(text: string): Result<null> {
  const errors: string[] = [];
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) errors.push('SKILL.md has no front matter block at the top');
  else {
    const field = (k: string): string | undefined => new RegExp(`^${k}:[ \\t]*(.+)$`, 'm').exec(m[1]!)?.[1]?.trim();
    if (field('name') !== SKILL_NAME) errors.push(`front matter "name" must be ${SKILL_NAME}`);
    const d = field('description');
    if (!d || d.length < 20 || d.length > 1024) errors.push('front matter "description" must be one line of 20 to 1024 characters');
  }
  if (!text.split(/\r?\n/).some((l) => l.startsWith(SKILL_MARKER_PREFIX))) errors.push('SKILL.md has no arcfactory marker line');
  return errors.length > 0 ? fail(...errors) : ok(null);
}

export function readBundledSkill(path = BUNDLED_SKILL_PATH): Result<string> {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) { return fail(`the bundled skill could not be read at ${path}: ${(e as NodeJS.ErrnoException).code ?? 'error'}`); }
  // A checkout with core.autocrlf (Windows) turns this file's line endings into CRLF. The installed skill is always LF, so the same bytes
  // are written, compared and validated on every platform.
  text = text.replaceAll('\r\n', '\n');
  const v = validateSkillText(text);
  return v.ok ? ok(text) : fail(...v.errors);
}

export interface SkillTarget { label: 'claude' | 'codex' | 'dir'; /** The skills root: the skill goes in `<root>/arcfactory/SKILL.md`. */ root: string }

/** HOME is resolved the way the state directory is: `HOME` on POSIX, `USERPROFILE` (then `HOME`) on Windows. Never the OS user database. */
export function homeOf(env: Record<string, string | undefined>, platform: string): string | null {
  const h = platform === 'win32' ? (env['USERPROFILE'] || env['HOME']) : env['HOME'];
  if (!h) return null;
  return h.startsWith('/') || /^[A-Za-z]:[\\/]/.test(h) || h.startsWith('\\\\') ? h : null;
}

export function resolveTargets(o: { claude: boolean; codex: boolean; dir?: string; cwd: string; env: Record<string, string | undefined>; platform: string }): Result<SkillTarget[]> {
  if (o.dir !== undefined) {
    if (o.claude || o.codex) return fail('--dir replaces --claude and --codex; give one or the other');
    return ok([{ label: 'dir', root: resolve(o.cwd, o.dir) }]);
  }
  const home = homeOf(o.env, o.platform);
  if (home === null) return fail(`cannot locate the home directory: ${o.platform === 'win32' ? 'USERPROFILE and HOME are' : 'HOME is'} unset or not absolute`);
  const both = !o.claude && !o.codex;
  const out: SkillTarget[] = [];
  if (o.claude || both) out.push({ label: 'claude', root: join(home, '.claude', 'skills') });
  if (o.codex || both) out.push({ label: 'codex', root: join(home, '.codex', 'skills') });
  return ok(out);
}

export type SkillState = 'create' | 'update' | 'unchanged' | 'refused';
export interface SkillPlan { target: SkillTarget; file: string; state: SkillState; reason?: string }

const MAX_BYTES = 1024 * 1024;

export function planSkill(targets: readonly SkillTarget[], text: string): SkillPlan[] {
  return targets.map((target) => {
    const dir = join(target.root, SKILL_NAME);
    const file = join(dir, 'SKILL.md');
    const refuse = (reason: string): SkillPlan => ({ target, file, state: 'refused', reason });
    for (const p of [dir, file]) {
      let st;
      try { st = lstatSync(p); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
        return refuse(`${p} cannot be inspected (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
      }
      if (st.isSymbolicLink()) return refuse(`${p} is a symbolic link; it was not followed and nothing was written through it`);
      if (p === dir && !st.isDirectory()) return refuse(`${p} exists and is not a directory`);
      if (p === file) {
        if (!st.isFile()) return refuse(`${p} exists and is not a regular file`);
        if (st.size > MAX_BYTES) return refuse(`${p} is larger than ${MAX_BYTES} bytes and is not an arcFactory skill file`);
        const existing = readFileSync(p, 'utf8');
        if (!existing.split(/\r?\n/).some((l) => l.startsWith(SKILL_MARKER_PREFIX))) {
          return refuse(`${p} exists and was not written by arcfactory (it has no arcfactory marker line), so it was left alone`);
        }
        return { target, file, state: existing.replaceAll('\r\n', '\n') === text ? 'unchanged' : 'update' };
      }
    }
    return { target, file, state: 'create' };
  });
}

/** Write the plans that change something. Call only when none is refused. Never touches a shell startup file. */
export function applySkill(plans: readonly SkillPlan[], text: string): void {
  for (const p of plans) {
    if (p.state === 'create') { mkdirSync(dirname(p.file), { recursive: true }); writeFileSync(p.file, text, { flag: 'wx' }); }
    else if (p.state === 'update') writeFileSync(p.file, text);
  }
}
