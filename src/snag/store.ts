// The snag file: one small append-only JSONL under the arcfactory data root, outside every repository. It is NOT the run log, NOT the signed
// approval ledger, and this module imports nothing from `src/store` (no run log, no approval key, no lock): a snag cannot alter run state,
// cannot sign anything, and is never read by any gate. Reading it is only ever for a person to look at.
import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { escapeControl } from '../packet/sanitize.ts';
import { redactSnagText } from './redact.ts';
import type { SnagRedactOptions } from './redact.ts';

export const SNAG_FILE = 'snags.jsonl';
/** The longest text a person may give, in characters, counted before redaction. */
export const MAX_SNAG_CHARS = 1000;
/** The file stops growing here; the person exports it and removes it themselves. */
export const MAX_SNAG_FILE_BYTES = 1_048_576;
/** Masks can be longer than what they replace, so the stored text has its own cap. */
const STORED_MAX_CHARS = MAX_SNAG_CHARS * 4;
export const COMMAND_TAG = /^[a-z][a-z0-9-]{0,31}$/;

export interface SnagRecord {
  format: 1;
  ts: string;
  /** Already redacted: this is the only text that was ever stored. */
  text: string;
  command?: string;
  arcfactory: string;
  node: string;
  platform: string;
  redactions: number;
}

export type TextProblem = 'empty' | 'too_long' | 'binary';

/** Why a snag text is refused, or null. Length is counted in characters of what the person typed, before redaction. */
export function textProblem(text: string): TextProblem | null {
  if (text.includes('\u0000')) return 'binary';
  if (text.trim() === '') return 'empty';
  if ([...text.trim()].length > MAX_SNAG_CHARS) return 'too_long';
  return null;
}

export function snagFileIn(dataRoot: string): string { return join(dataRoot, SNAG_FILE); }

export function buildSnag(input: { text: string; command?: string; now: Date; arcfactory: string; platform: string; node: string }, opts: SnagRedactOptions): SnagRecord {
  const r = redactSnagText(input.text, opts);
  return {
    format: 1, ts: input.now.toISOString(), text: r.text.slice(0, STORED_MAX_CHARS), ...(input.command !== undefined ? { command: input.command } : {}),
    arcfactory: input.arcfactory, node: input.node, platform: input.platform, redactions: r.redactions,
  };
}

export type AppendOutcome = { ok: true; file: string } | { ok: false; reason: 'full' | 'link' | 'io'; message: string };

/** Appends one record. Refuses a symbolic link in the snag file's place and a file that has reached the size cap. */
export function appendSnag(file: string, record: SnagRecord): AppendOutcome {
  try {
    mkdirSync(dirname(file), { recursive: true });
    let size = 0;
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'link', message: `${file} is a link or not a regular file; it was left alone` };
      size = st.size;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const line = `${JSON.stringify(record)}\n`;
    if (size + Buffer.byteLength(line) > MAX_SNAG_FILE_BYTES) return { ok: false, reason: 'full', message: `${file} has reached ${MAX_SNAG_FILE_BYTES} bytes` };
    if (size === 0) { const fd = openSync(file, 'a', 0o600); try { writeSync(fd, line); } finally { closeSync(fd); } } else appendFileSync(file, line);
    return { ok: true, file };
  } catch (e) {
    return { ok: false, reason: 'io', message: `${file} could not be written: ${(e as Error).message}` };
  }
}

export interface SnagRead { records: SnagRecord[]; corruptLines: number }

/**
 * Reads every record it can. A line that is not a snag record is counted and skipped; the file is never repaired or rewritten. Text and tags are
 * redacted and escaped again on the way out, because the file is plain text anyone with the owner's permissions can append to.
 */
export function readSnags(file: string, opts: SnagRedactOptions): SnagRead {
  let raw: string;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return { records: [], corruptLines: 0 };
    raw = readFileSync(file, 'utf8');
  } catch { return { records: [], corruptLines: 0 }; }
  const records: SnagRecord[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let v: unknown;
    try { v = JSON.parse(line); } catch { corruptLines++; continue; }
    const o = v as Record<string, unknown> | null;
    if (!o || typeof o !== 'object' || o['format'] !== 1 || typeof o['text'] !== 'string' || typeof o['ts'] !== 'string') { corruptLines++; continue; }
    const text = redactSnagText(o['text'], opts).text.slice(0, STORED_MAX_CHARS);
    const command = typeof o['command'] === 'string' && COMMAND_TAG.test(o['command']) ? o['command'] : undefined;
    const tag = (x: unknown): string => (typeof x === 'string' ? escapeControl(x).slice(0, 64) : '?');
    records.push({
      format: 1, ts: tag(o['ts']), text, ...(command ? { command } : {}), arcfactory: tag(o['arcfactory']), node: tag(o['node']), platform: tag(o['platform']),
      redactions: typeof o['redactions'] === 'number' && Number.isFinite(o['redactions']) ? Math.max(0, Math.floor(o['redactions'])) : 0,
    });
  }
  return { records, corruptLines };
}

/** Plain text for pasting into an issue. Headed so a reader knows what it is; the reminder to review it is the caller's to print apart from this. */
export function renderSnagText(read: SnagRead): string {
  const lines = [`arcFactory snags (${read.records.length}): friction recorded locally, redacted on a best-effort basis`, ''];
  read.records.forEach((r, i) => {
    lines.push(`${i + 1}. [${r.ts}]${r.command ? ` (${r.command})` : ''} ${r.text}`);
    lines.push(`   arcfactory ${r.arcfactory}, node ${r.node}, ${r.platform}`);
  });
  if (read.records.length === 0) lines.push('(no snags recorded)');
  return `${lines.join('\n')}\n`;
}
