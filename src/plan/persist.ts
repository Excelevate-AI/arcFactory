import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '../domain/digest.ts';
import type { ProjectMap } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { validateMap } from './validate.ts';

const mapDir = (repoRoot: string) => join(repoRoot, 'docs', 'arcfactory');
const jsonPath = (repoRoot: string) => join(mapDir(repoRoot), 'map.json');
const mdPath = (repoRoot: string) => join(mapDir(repoRoot), 'map.md');

/** Canonical file text: keys sorted recursively, two-space indent, one trailing newline. */
function canonicalFile(map: ProjectMap): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(map)), null, 2)}\n`;
}

async function atomicWrite(path: string, text: string, crashAt?: (point: string) => void, label = ''): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    crashAt?.(`${label}:temp-written`);
    await rename(tmp, path);
    crashAt?.(`${label}:renamed`);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** A killed writer leaves `map.json.<pid>.tmp` or `map.md.<pid>.tmp` behind; they are never read, so clear them before writing again. */
async function removeStaleTemps(repoRoot: string): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(mapDir(repoRoot)); } catch { return; }
  for (const n of names) if (/^map\.(json|md)\.\d+\.tmp$/.test(n)) await rm(join(mapDir(repoRoot), n), { force: true });
}

/** Reads and validates docs/arcfactory/map.json. */
export async function readMap(repoRoot: string): Promise<Result<ProjectMap>> {
  const path = jsonPath(repoRoot);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fail(`map not found: ${path}`);
    return fail(`map unreadable: ${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return fail(`map is not valid JSON: ${path}: ${(e as Error).message}`);
  }
  return validateMap(raw);
}

/**
 * Writes map.json (canonical) and map.md. Only a valid map is written. Never replaces an on-disk map with a
 * higher revision, nor a file it cannot read: stale or concurrent writers lose, they do not overwrite.
 * The check-then-rename is not a cross-process lock; V1 has one controlling machine per project.
 */
export interface WriteMapOptions {
  /** Called when map.json is written but its map.md projection could not be (map.json is the source of truth and is in force). */
  onWarning?: (warning: string) => void;
  /** Crash seam, test only: called with `map.json:temp-written`, `map.json:renamed`, `map.md:temp-written`, `map.md:renamed`. */
  crashAt?: (point: string) => void;
}

export async function writeMap(repoRoot: string, map: ProjectMap, opts: WriteMapOptions = {}): Promise<Result<string>> {
  const valid = validateMap(map);
  if (!valid.ok) return valid;
  const path = jsonPath(repoRoot);

  let existing: string | undefined;
  try {
    existing = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return fail(`refusing to overwrite map.json: existing file is unreadable (${(e as Error).message})`);
    }
  }
  if (existing !== undefined) {
    let onDisk: unknown;
    try { onDisk = JSON.parse(existing); } catch { onDisk = undefined; }
    const rev = (onDisk as { revision?: unknown } | null | undefined)?.revision;
    if (typeof rev !== 'number') return fail('refusing to overwrite map.json: existing file is unreadable (no numeric revision)');
    if (rev > valid.value.revision) {
      return fail(`refusing to overwrite map.json: on-disk revision ${rev} is higher than revision ${valid.value.revision}`);
    }
  }

  // Order matters for honesty: render everything first, write map.json (the record that is in force) atomically, and only
  // then the map.md projection. A map.md failure can no longer be reported as "approval not written".
  let jsonText: string;
  let mdText: string;
  try {
    jsonText = canonicalFile(valid.value);
    mdText = renderMapMarkdown(valid.value);
    await mkdir(mapDir(repoRoot), { recursive: true });
    await removeStaleTemps(repoRoot);
    await atomicWrite(path, jsonText, opts.crashAt, 'map.json');
  } catch (e) {
    return fail(`map.json not written: ${(e as Error).message}`);
  }
  try {
    await atomicWrite(mdPath(repoRoot), mdText, opts.crashAt, 'map.md');
  } catch (e) {
    opts.onWarning?.(`map.md was not updated (${(e as Error).message}); map.json is written and is the record in force`);
  }
  return ok(path);
}

const cell = (s: string): string => s.replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
const list = (xs: readonly string[]): string => (xs.length === 0 ? 'none' : xs.join(', '));

/** A projection of the file: it shows the `approval` block as written. Whether the plan is approved is decided from the signed record (`planApprovalState`), never from this. */
function statusLine(map: ProjectMap): string {
  if (map.approval && map.approval.planRevision === map.revision) {
    const a = map.approval;
    return `**Status: approved revision ${a.planRevision}** by ${a.approver} at ${a.at} (${a.approvalId})`;
  }
  if (map.approval) {
    return `**Status: PROPOSAL, not approved** (revision ${map.revision}; the approval of revision ${map.approval.planRevision} no longer applies)`;
  }
  return `**Status: PROPOSAL, not approved** (revision ${map.revision})`;
}

/** Human-readable projection of the map. map.json stays the source of truth. */
export function renderMapMarkdown(map: ProjectMap): string {
  const out: string[] = [];
  out.push(`# Project map: ${map.projectId}`, '', statusLine(map), '');
  out.push(`- Job: ${map.job}`, `- Size: ${map.size}`, `- Revision: ${map.revision}`, '');
  out.push('## Outcome', '', map.outcome, '');
  out.push('## Constraints', '', ...(map.constraints.length ? map.constraints.map((c) => `- ${c}`) : ['- none']), '');
  out.push('## Trust boundaries', '', ...(map.trustBoundaries.length ? map.trustBoundaries.map((c) => `- ${c}`) : ['- none']), '');
  out.push('## Acceptance', '', '| ID | Acceptance | Checks |', '| --- | --- | --- |');
  for (const a of map.acceptance) out.push(`| ${cell(a.id)} | ${cell(a.text)} | ${cell(list(a.checkIds))} |`);
  out.push('', '## Slices', '', '| ID | Title | Depends on | Acceptance | Owner | Allowed paths |', '| --- | --- | --- | --- | --- | --- |');
  for (const s of map.slices) {
    out.push(`| ${cell(s.id)} | ${cell(s.title)} | ${cell(list(s.dependsOn))} | ${cell(list(s.acceptanceIds))} | ${cell(s.owner)} | ${cell(list(s.allowedPaths))} |`);
  }
  if (map.requirements) {
    out.push('', '## Requirements ledger', '', `Requirements file: ${cell(map.requirements.file)} (approved separately: "arcfactory requirements approve")`, '');
    out.push('| Slice | Covers |', '| --- | --- |');
    for (const s of map.slices) out.push(`| ${cell(s.id)} | ${cell(list(s.covers ?? []))} |`);
  }
  out.push('');
  return out.join('\n');
}
