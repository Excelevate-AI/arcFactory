import { buildIndex } from '../../lens/build.ts';
import { askBlast, askFind, askRoute, askUsers } from '../../lens/answer.ts';
import type { Base, IndexNote } from '../../lens/answer.ts';
import { loadIndex, readSavedIndex } from '../../lens/load.ts';
import type { Loaded } from '../../lens/load.ts';
import { createLensServer, serveLines } from '../../lens/mcp.ts';
import { writeIndexFile } from '../../lens/persist.ts';
import { buildGraph } from '../../lens/query.ts';
import { coverageLines, renderBlast, renderFind, renderRoute, renderUsers } from '../../lens/render.ts';
import { plural, safe, scrubDeep } from '../../lens/text.ts';
import { ADVISORY } from '../../lens/types.ts';
import { coverageOf } from '../../lens/query.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { findWorkTreeRoot, lensLocation } from '../lensStore.ts';

export const usage = [
  'usage: arcfactory lens build [--full] [--json]',
  '       arcfactory lens find <name> [--json]',
  '       arcfactory lens users <file-or-symbol> [--limit N] [--json]',
  '       arcfactory lens blast <file> [--depth N] [--limit N] [--json]',
  '       arcfactory lens route <fileA> <fileB> [--json]',
  '       arcfactory lens mcp',
  '',
  'A static code index of the repository holding the current directory: files, imports, top-level symbols, and calls where exactly one definition matches.',
  'ADVISORY. It is our own line scan, with no type resolution, and it runs nothing from the repository. It is not a boundary and not evidence for any gate.',
  'Indexed: TypeScript/JavaScript (.ts .tsx .mts .cts .js .jsx .mjs .cjs) and Python (.py). Every other source language present is reported as "not indexed" with its file count.',
  'Every answer prints its coverage (files indexed, languages not indexed, files skipped) and says when a name or an import could mean several things: candidates are listed, never guessed.',
  '',
  'build   Index the files and save the index outside the repository, in the project\'s state directory (lens/index.json). The only command that writes.',
  '        Only files whose content hash changed are re-scanned; --full re-scans everything. The saved bytes are the same either way.',
  'find    Files and top-level symbols with that exact name or path.',
  'users   Who imports a file, or imports and calls a symbol (a file path, path#symbol, or a symbol name).',
  'blast   Files that import a file, directly or through others, by depth, with counts. Output is capped and says so.',
  'route   The shortest chain of imports between two files, or "no static route found" with the coverage that limits the answer.',
  'mcp     A read-only MCP server on stdin/stdout (JSON-RPC, one message per line) with the tools lens_find, lens_users, lens_blast, lens_route and lens_coverage.',
  '        It writes nothing, starts no process and has no access to run state, the run log or approval keys.',
  '',
  'Without a saved index the query commands build one in memory and write nothing; with one they bring it up to date in memory. Paths are repository-relative.',
  '--json prints the answer as one JSON document with "schemaVersion": 1.',
  'Exit 0: answered (including "no match" for find and "no static route found"). Exit 2: ambiguous, candidates listed. Exit 1: unknown file or symbol, refused path, or an error. Exit 3: usage mistake.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'build') return build(rest, io);
  if (sub === 'find') return query(rest, io, 'find');
  if (sub === 'users') return query(rest, io, 'users');
  if (sub === 'blast') return query(rest, io, 'blast');
  if (sub === 'route') return query(rest, io, 'route');
  if (sub === 'mcp') return mcp(rest, io);
  return usageError(io, sub ? `unknown lens command "${sub}"` : 'lens needs a command', usage);
}

interface Ctx { root: string; indexPath: string | null; fromRecipe: boolean }

function context(io: Io, stage: string): Ctx | null {
  const root = findWorkTreeRoot(io.cwd);
  if (root === null) {
    reportFailure(io, { error: `${io.cwd} is not inside a Git work tree`, stage, workChanged: 'no', next: 'Run arcfactory from inside the repository you want to index.' });
    return null;
  }
  const loc = lensLocation(io, root);
  return { root, indexPath: loc.ok ? loc.value.indexPath : null, fromRecipe: loc.ok && loc.value.fromRecipe };
}

const noteOf = (l: Loaded): IndexNote => ({ hash: l.index.indexHash, saved: l.saved, ...(l.reason ? { reason: l.reason } : {}), filesScanned: l.stats.scanned, filesReused: l.stats.reused });
const json = (v: unknown): string => `${JSON.stringify(scrubDeep(v), null, 2)}\n`;

function intFlag(v: string | undefined, name: string, lo: number, hi: number, io: Io): number | undefined | null {
  if (v === undefined) return undefined;
  const n = /^\d{1,6}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isInteger(n) || n < lo || n > hi) { usageError(io, `--${name} must be a whole number from ${lo} to ${hi}`, usage); return null; }
  return n;
}

async function build(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { json: { type: 'boolean' }, full: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  if (p.positionals.length > 0) return usageError(io, 'lens build takes no path: it indexes the repository holding the current directory', usage);
  const ctx = context(io, 'lens build');
  if (!ctx) return 1;
  const loc = lensLocation(io, ctx.root);
  if (!loc.ok) return reportFailure(io, { error: loc.error, stage: 'lens build', workChanged: 'no', next: 'Set LOCALAPPDATA (Windows) or XDG_STATE_HOME or HOME (elsewhere) so the index has a home outside the repository.' });
  const saved = p.values.full ? ({ state: 'absent' } as const) : readSavedIndex(loc.value.indexPath);
  const { index, stats } = buildIndex(ctx.root, saved.state === 'ok' ? { prev: saved.index } : {});
  let bytes: number;
  try { bytes = writeIndexFile(loc.value.indexPath, index); } catch (e) {
    return reportFailure(io, { error: `could not save the index to ${loc.value.indexPath}: ${e instanceof Error ? e.message : String(e)}`, stage: 'lens build', workChanged: 'unknown', next: 'Check that the state directory is writable, then run "arcfactory lens build" again. Nothing inside the repository was touched.' });
  }
  const note: IndexNote = { hash: index.indexHash, saved: 'refreshed', filesScanned: stats.scanned, filesReused: stats.reused };
  const cov = coverageOf(index);
  if (p.values.json) {
    io.stdout.write(json({ schemaVersion: 1, advisory: ADVISORY, tool: 'build', status: 'ok', path: loc.value.indexPath, bytes, files: index.files.length, scanned: stats.scanned, reused: stats.reused, indexHash: index.indexHash, coverage: cov }));
    return 0;
  }
  io.stdout.write(`${[
    'ARCFACTORY LENS: build', ADVISORY, '',
    `Indexed ${plural(index.files.length, 'file')}: ${stats.scanned} scanned, ${stats.reused} reused unchanged (every file is read and hashed; only changed ones are re-scanned).`,
    `Saved ${bytes} bytes to ${safe(loc.value.indexPath)}`,
    'That is private derived state outside the repository: nothing in the work tree changed, and nothing else was written.',
    ...(loc.value.fromRecipe ? [] : [`No valid project recipe here, so the state directory is keyed "${loc.value.projectId}"; "arcfactory init" would use the project's own.`]),
    '', ...coverageLines(cov), `Index ${note.hash.slice(0, 12)} (sha256 of the canonical content; no clock or path in it)`,
  ].join('\n')}\n`);
  return 0;
}

type QueryKind = 'find' | 'users' | 'blast' | 'route';

async function query(args: string[], io: Io, kind: QueryKind): Promise<number> {
  const options = {
    json: { type: 'boolean' as const },
    ...(kind === 'users' ? { limit: { type: 'string' as const } } : {}),
    ...(kind === 'blast' ? { limit: { type: 'string' as const }, depth: { type: 'string' as const } } : {}),
  };
  const p = parseOrUsage(args, options, io, usage, true);
  if (typeof p === 'number') return p;
  const want = kind === 'route' ? 2 : 1;
  if (p.positionals.length !== want) return usageError(io, kind === 'route' ? 'lens route needs exactly two files' : `lens ${kind} needs exactly one ${kind === 'find' ? 'name' : kind === 'blast' ? 'file' : 'file or symbol'}`, usage);
  const v = p.values as { json?: boolean; limit?: string; depth?: string };
  const limit = intFlag(v.limit, 'limit', 1, 1000, io);
  const depth = intFlag(v.depth, 'depth', 1, 50, io);
  if (limit === null || depth === null) return 3;
  const ctx = context(io, `lens ${kind}`);
  if (!ctx) return 1;
  const loaded = loadIndex(ctx.root, ctx.indexPath);
  const graph = buildGraph(loaded.index);
  const note = noteOf(loaded);
  const [a0, a1] = p.positionals as [string, string];
  const ro = { root: ctx.root };
  let answer: Base;
  let text: string;
  let failed: boolean;
  if (kind === 'find') { const a = askFind(graph, note, a0, ro); answer = a; text = renderFind(a); failed = a.status === 'refused'; }
  else if (kind === 'users') { const a = askUsers(graph, note, a0, { ...ro, ...(limit !== undefined ? { limit } : {}) }); answer = a; text = renderUsers(a); failed = a.status === 'refused' || a.status === 'none'; }
  else if (kind === 'blast') { const a = askBlast(graph, note, a0, { ...ro, ...(depth !== undefined ? { depth } : {}), ...(limit !== undefined ? { limit } : {}) }); answer = a; text = renderBlast(a); failed = a.status === 'refused' || a.status === 'none'; }
  else { const a = askRoute(graph, note, a0, a1, ro); answer = a; text = renderRoute(a); failed = a.status === 'refused' || (a.status === 'none' && a.found === undefined); }

  if (failed) {
    if (p.values.json) io.stdout.write(json(answer));
    return reportFailure(io, {
      error: answer.message ?? 'nothing matched', stage: `lens ${kind}`, workChanged: 'no',
      next: answer.status === 'refused' ? 'Give a path relative to the repository root, for example src/index.ts.' : 'Check the spelling with "arcfactory lens find <name>"; only TypeScript/JavaScript and Python files are indexed.',
    });
  }
  io.stdout.write(p.values.json ? json(answer) : text);
  return answer.status === 'ambiguous' ? 2 : 0;
}

async function mcp(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  if (p.positionals.length > 0) return usageError(io, 'lens mcp takes no arguments', usage);
  const ctx = context(io, 'lens mcp');
  if (!ctx) return 1;
  const server = createLensServer({ root: ctx.root, load: () => loadIndex(ctx.root, ctx.indexPath) });
  await serveLines(server, () => io.stdin.readLine(), (text) => { io.stdout.write(text); });
  return 0;
}
