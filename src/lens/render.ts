// Plain-text rendering of lens answers for the CLI. Every repository-derived string goes through `safe`, so a file name or an identifier can
// never carry a control sequence into a terminal.
import type { Base as Answer } from './answer.ts';
import { ADVISORY } from './types.ts';
import { LIMITS } from './answer.ts';
import type { BlastAnswer, Candidate, CoverageAnswer, FindAnswer, IndexNote, RouteAnswer, UsersAnswer } from './answer.ts';
import type { CoverageSummary, Importer } from './query.ts';
import { plural, safe } from './text.ts';

export function coverageLines(c: CoverageSummary): string[] {
  const L: string[] = ['Coverage (what this answer can and cannot see)'];
  L.push(`  indexed: ${plural(c.filesIndexed, 'file')}${c.indexed.length ? ` (${c.indexed.map((x) => `${x.language} ${x.files}`).join(', ')})` : ''}`);
  L.push(c.notIndexed.length === 0
    ? '  not indexed: no other source language was seen'
    : `  not indexed: ${c.notIndexed.map((x) => `${x.language} ${plural(x.files, 'file')}`).join(', ')} (no graph at all for these; an empty answer about them means "not looked at")`);
  const s = c.skipped;
  const bits = [
    s.oversize > 0 ? `${s.oversize} over the size cap` : '', s.binary > 0 ? `${s.binary} binary or not UTF-8` : '', s.unreadable > 0 ? `${s.unreadable} unreadable` : '',
    s.generated > 0 ? `${s.generated} minified or bundled` : '', s.symlinks > 0 ? `${plural(s.symlinks, 'symbolic link')} not followed` : '',
    s.unreadableDirs > 0 ? `${plural(s.unreadableDirs, 'directory', 'directories')} not listable` : '',
  ].filter(Boolean);
  L.push(`  skipped: ${bits.length ? bits.join(', ') : 'none'}${s.dirs.length ? `; directories not walked: ${s.dirs.map(safe).join(', ')}` : ''}`);
  if (s.truncated) L.push('  the walk stopped at its file or depth cap: every count here is a lower bound');
  const i = c.imports;
  L.push(`  imports: ${i.total} seen; ${i.file} resolved to a repo file, ${i.ambiguous} ambiguous (candidates listed, none chosen), ${i.external} external or aliased, ${i.unindexed} to unindexed files, ${i.missing} not found${i.dynamicUnresolved > 0 ? `; ${i.dynamicUnresolved} computed dynamic import${i.dynamicUnresolved === 1 ? '' : 's'} not resolved` : ''}`);
  L.push(`  calls linked to one definition: ${c.calls.resolved}; with several candidates: ${c.calls.ambiguous}`);
  return L;
}

export function indexLine(n: IndexNote): string {
  const how = n.saved === 'none' ? 'no saved index: built in memory just now (nothing was written; "arcfactory lens build" saves one)'
    : n.saved === 'current' ? 'the saved index matches the files'
      : n.saved === 'refreshed' ? 'the saved index was behind the files and was brought up to date in memory (nothing was written; "arcfactory lens build" saves it)'
        : `the saved index was ignored (${safe(n.reason ?? 'unusable')}) and one was built in memory`;
  return `Index ${n.hash.slice(0, 12)}: ${how}; ${n.filesScanned} scanned, ${n.filesReused} reused`;
}

const cand = (c: Candidate): string => (c.kind === 'file' ? `file ${safe(c.path)}` : `${c.symbolKind} ${safe(c.name)} in ${safe(c.path)}:${c.line}`);

function importerLine(i: Importer): string {
  return `  ${safe(i.path)}:${i.line}  ${i.kind}${i.typeOnly ? ' (type only)' : ''} ${JSON.stringify(safe(i.spec))}${i.names && i.names.length ? `  [${i.names.map(safe).join(', ')}]` : ''}`;
}

function frame(command: string, advisory: string, body: string[], a: Answer): string {
  return `${['ARCFACTORY LENS: ' + command, advisory, '', ...body, '', ...coverageLines(a.coverage), indexLine(a.index)].join('\n')}\n`;
}

function candidateBlock(a: { message?: string; candidates: Candidate[] }): string[] {
  return [`${safe(a.message ?? 'several things match')}`, ...a.candidates.slice(0, 25).map((c) => `  ${cand(c)}`), ...(a.candidates.length > 25 ? [`  ... and ${a.candidates.length - 25} more`] : [])];
}

export function renderFind(a: FindAnswer): string {
  const body: string[] = [];
  if (a.status === 'refused') body.push(`refused: ${safe(a.message ?? '')}`);
  else if (a.status === 'none') {
    body.push(`No match for ${JSON.stringify(safe(a.query))}.`);
    if (a.similar.length > 0) body.push('Similar names (case-insensitive substring; not matches):', ...a.similar.map((d) => `  ${d.kind} ${safe(d.name)} in ${safe(d.path)}:${d.line}`));
  } else {
    if (a.files.length > 0) body.push(`Files (${a.files.length}${a.files.length > 1 ? ', several: none is chosen' : ''}):`, ...a.files.map((f) => `  ${safe(f.path)}  [${f.language}, ${plural(f.symbols, 'top-level symbol')}]`));
    if (a.symbols.length > 0) body.push(`Definitions (${a.symbols.length}${a.symbols.length > 1 ? ', several: none is chosen' : ''}):`, ...a.symbols.map((d) => `  ${d.kind} ${safe(d.name)}  ${safe(d.path)}:${d.line}`));
  }
  return frame(`find ${safe(a.query)}`, ADVISORY, body, a);
}

export function renderUsers(a: UsersAnswer): string {
  const body: string[] = [];
  if (a.status !== 'ok' || !a.target) body.push(...(a.status === 'ambiguous' ? candidateBlock(a) : [`${a.status === 'refused' ? 'refused' : 'not found'}: ${safe(a.message ?? '')}`]));
  else {
    const t = a.target;
    body.push(t.kind === 'file' ? `Users of file ${safe(t.path)}` : `Users of ${t.def.kind} ${safe(t.def.name)} (${safe(t.def.path)}:${t.def.line})`);
    body.push(`Importers: ${a.total?.importers ?? 0}${t.kind === 'symbol' ? ' (files whose import binds this name)' : ''}`, ...(a.importers ?? []).map(importerLine));
    if (t.kind === 'symbol') {
      body.push(`Callers (linked because exactly one definition matched): ${a.total?.callers ?? 0}`, ...(a.callers ?? []).map((c) => `  ${safe(c.path)}  ${safe(c.name)}() at line ${c.lines.join(', ')}`));
    }
    if ((a.total?.maybe ?? 0) > 0) body.push(`Possible importers (the import could mean this file or others; none claimed): ${a.total?.maybe}`, ...(a.maybe ?? []).map(importerLine));
    if (a.truncated) body.push(`Output is capped: showing the first of ${a.total?.importers} importers, ${a.total?.callers} callers and ${a.total?.maybe} possible importers; use --limit N to see more.`);
  }
  return frame(`users ${safe(a.arg)}`, ADVISORY, body, a);
}

export function renderBlast(a: BlastAnswer): string {
  const body: string[] = [];
  if (a.status !== 'ok' || a.root === undefined) body.push(...(a.status === 'ambiguous' ? candidateBlock(a) : [`${a.status === 'refused' ? 'refused' : 'not found'}: ${safe(a.message ?? '')}`]));
  else {
    body.push(`Blast radius of ${safe(a.root)}: ${plural(a.total ?? 0, 'file')} import it, directly or through other files (importers only: what this file imports is not counted)`);
    for (const l of a.levels ?? []) {
      body.push(`  depth ${l.depth}: ${plural(l.count, 'file')}${l.files.length < l.count ? ` (${l.files.length} listed)` : ''}`, ...l.files.map((f) => `    ${safe(f)}`));
    }
    if ((a.levels ?? []).length === 0) body.push('  nothing in the index imports it (as far as this scan can see)');
    if (a.truncated) body.push(`Output is capped at ${a.listed} listed files of ${a.total}; the counts per depth are complete. Use --limit N to list more.`);
    if (a.depthLimited) body.push('The depth limit stopped the search while more importers remained; use --depth N for more.');
    if ((a.ambiguousMayAdd ?? 0) > 0) body.push(`${plural(a.ambiguousMayAdd!, 'import')} elsewhere may point at one of these files among several candidates and could add importers; none is counted.`);
  }
  return frame(`blast ${safe(a.arg)}`, ADVISORY, body, a);
}

export function renderRoute(a: RouteAnswer): string {
  const body: string[] = [];
  if (a.status === 'refused' || (a.status === 'none' && a.found === undefined)) body.push(`${a.status === 'refused' ? 'refused' : 'not found'}: ${safe(a.message ?? '')}`);
  else if (a.status === 'ambiguous') body.push(...candidateBlock(a));
  else if (!a.found) {
    body.push(`no static route found between ${safe(a.from)} and ${safe(a.to)}`);
    body.push('That means no chain of resolved imports in the indexed files links them in either direction. It does not mean they are independent: calls through unindexed languages, package aliases, computed imports and ambiguous imports are not followed (see coverage below).');
  } else {
    body.push(a.direction === 'forward' ? `${safe(a.from)} reaches ${safe(a.to)} through ${plural(a.hops?.length ?? 0, 'import')}:` : `No route from ${safe(a.from)}; the reverse holds: ${safe(a.to)} reaches ${safe(a.from)} through ${plural(a.hops?.length ?? 0, 'import')}:`);
    for (const h of a.hops ?? []) body.push(`  ${safe(h.from)}:${h.line}  imports ${JSON.stringify(safe(h.spec))}  ->  ${safe(h.to)}`);
    if ((a.hops ?? []).length === 0) body.push(`  (${safe(a.from)} is ${safe(a.to)})`);
    body.push('Shortest by number of imports; other routes may exist.');
  }
  return frame(`route ${safe(a.from)} ${safe(a.to)}`, ADVISORY, body, a);
}

export function renderCoverage(a: CoverageAnswer): string {
  return frame('coverage', ADVISORY, ['Limits of the scan:', ...a.limits.map((l) => `  - ${l}`)], a);
}

export const renderLimits = (): string[] => [...LIMITS];
