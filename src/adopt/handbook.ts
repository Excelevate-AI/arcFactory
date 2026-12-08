import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { cleanText } from './safe.ts';
import { HANDBOOK_END, HANDBOOK_LINES, HANDBOOK_VERSION } from './handbook-text.ts';

// The file is handled as a latin1 string so every byte outside our block round-trips exactly; our block is ASCII.

export type BlockEdit =
  | { kind: 'created' | 'appended' | 'replaced' | 'unchanged'; text: string; eol: '\n' | '\r\n' }
  | { kind: 'refused'; reason: string };

const MARKER_BEGIN = /^<!-- arcfactory:handbook:begin v(\d+) -->$/;
const SUB_BEGIN = 'arcfactory:handbook:begin';
const SUB_END = 'arcfactory:handbook:end';

interface Line { start: number; end: number; text: string; terminator: string }

function linesOf(text: string): Line[] {
  const out: Line[] = [];
  const re = /\r\n|\n|\r/g;
  let start = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push({ start, end: m.index, text: text.slice(start, m.index), terminator: m[0] });
    start = m.index + m[0].length;
  }
  out.push({ start, end: text.length, text: text.slice(start), terminator: '' });
  return out;
}

function dominantEol(text: string): '\n' | '\r\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? '\r\n' : '\n';
}

export function renderBlock(eol: '\n' | '\r\n'): string { return HANDBOOK_LINES.join(eol); }

/**
 * Pure. Insert or refresh our marked block in `existing` (null: the file does not exist). Everything outside the block is preserved byte for byte;
 * the block uses the file's own line-ending style; a file without a final newline stays without one. Ambiguous marker states are refused, never guessed.
 */
export function applyBlock(existing: string | null): BlockEdit {
  if (existing === null) return { kind: 'created', text: `${renderBlock('\n')}\n`, eol: '\n' };
  const lines = linesOf(existing);
  const begins: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.text.trim();
    const hasB = lines[i]!.text.includes(SUB_BEGIN);
    const hasE = lines[i]!.text.includes(SUB_END);
    if (hasB && !MARKER_BEGIN.test(t)) return { kind: 'refused', reason: `a line mentions "${SUB_BEGIN}" but is not a handbook begin marker on a line of its own (line ${i + 1})` };
    if (hasE && t !== HANDBOOK_END) return { kind: 'refused', reason: `a line mentions "${SUB_END}" but is not a handbook end marker on a line of its own (line ${i + 1})` };
    if (hasB) begins.push(i);
    if (hasE) ends.push(i);
  }
  if (begins.length === 0 && ends.length === 0) {
    const eol = existing === '' ? '\n' : dominantEol(existing);
    const block = renderBlock(eol);
    if (existing === '') return { kind: 'appended', text: `${block}${eol}`, eol };
    const trailing = /(?:\r\n|\n|\r)*$/.exec(existing)![0];
    const breaks = (trailing.match(/\r\n|\n|\r/g) ?? []).length;
    const lead = eol.repeat(Math.max(0, 2 - breaks));
    const endsWithNewline = breaks > 0;
    return { kind: 'appended', text: `${existing}${lead}${block}${endsWithNewline ? eol : ''}`, eol };
  }
  if (begins.length !== 1 || ends.length !== 1) return { kind: 'refused', reason: `found ${begins.length} begin marker${begins.length === 1 ? '' : 's'} and ${ends.length} end marker${ends.length === 1 ? '' : 's'}; exactly one of each is needed` };
  const b = lines[begins[0]!]!;
  const e = lines[ends[0]!]!;
  if (ends[0]! < begins[0]!) return { kind: 'refused', reason: 'the end marker comes before the begin marker' };
  const version = Number(MARKER_BEGIN.exec(b.text.trim())![1]);
  if (version !== HANDBOOK_VERSION) return { kind: 'refused', reason: `the block was written by handbook version v${version}; this arcfactory writes v${HANDBOOK_VERSION}. Update arcfactory, or remove the block yourself` };
  const before = existing.slice(0, b.start);
  const after = existing.slice(e.end);
  const probe = before + after;
  const eol = /[\r\n]/.test(probe) ? dominantEol(probe) : dominantEol(existing);
  const next = before + renderBlock(eol) + after;
  return { kind: next === existing ? 'unchanged' : 'replaced', text: next, eol };
}

// ---- files -----------------------------------------------------------------------------------------------------------------------

export type HandbookTarget = 'AGENTS.md' | 'CLAUDE.md';
export type PlanState = 'create' | 'append' | 'replace' | 'unchanged' | 'same_file' | 'refused';

export interface FilePlan {
  file: HandbookTarget;
  state: PlanState;
  reason?: string;
  /** Existing bytes as latin1 text; null when the file does not exist. */
  before: string | null;
  after: string | null;
  eol?: '\n' | '\r\n';
  /** The file this plan writes to (a symlink inside the repository resolves to it). */
  writeTo?: string;
  sameAs?: HandbookTarget;
}

const MAX_BYTES = 2 * 1024 * 1024;

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function planHandbook(root: string, targets: readonly HandbookTarget[]): FilePlan[] {
  const realRoot = realpathSync.native(resolve(root));
  const plans: FilePlan[] = [];
  const seen = new Map<string, HandbookTarget>();
  for (const file of targets) {
    const path = join(realRoot, file);
    let st;
    try { st = lstatSync(path); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        const created = applyBlock(null) as { kind: 'created'; text: string };
        plans.push({ file, state: 'create', before: null, after: created.text, eol: '\n', writeTo: path });
        continue;
      }
      plans.push({ file, state: 'refused', reason: `${file} cannot be inspected (${cleanText((e as NodeJS.ErrnoException).code ?? 'error')})`, before: null, after: null }); continue;
    }
    let real = path;
    if (st.isSymbolicLink()) {
      try { real = realpathSync.native(path); } catch { plans.push({ file, state: 'refused', reason: `${file} is a symbolic link that does not resolve; it was not followed`, before: null, after: null }); continue; }
      if (!inside(realRoot, real)) { plans.push({ file, state: 'refused', reason: `${file} is a symbolic link that leaves the repository; it was not followed and nothing was written outside the repository`, before: null, after: null }); continue; }
      st = lstatSync(real);
    }
    if (!st.isFile()) { plans.push({ file, state: 'refused', reason: `${file} is not a regular file`, before: null, after: null }); continue; }
    if (st.size > MAX_BYTES) { plans.push({ file, state: 'refused', reason: `${file} is larger than ${MAX_BYTES} bytes; it was not edited`, before: null, after: null }); continue; }
    const first = seen.get(real);
    if (first) { plans.push({ file, state: 'same_file', before: null, after: null, sameAs: first }); continue; }
    seen.set(real, file);
    const before = readFileSync(real).toString('latin1');
    const edit = applyBlock(before);
    if (edit.kind === 'refused') { plans.push({ file, state: 'refused', reason: `${file}: ${edit.reason}`, before, after: null }); continue; }
    const state: PlanState = edit.kind === 'unchanged' ? 'unchanged' : edit.kind === 'appended' ? 'append' : 'replace';
    plans.push({ file, state, before, after: edit.text, eol: edit.eol, writeTo: real });
  }
  return plans;
}

/** Write every plan that changes something. Call only when no plan is refused. A new file is created exclusively; an existing one is rewritten in place. */
export function applyPlans(plans: readonly FilePlan[]): { file: HandbookTarget; did: 'created' | 'appended' | 'replaced' }[] {
  const done: { file: HandbookTarget; did: 'created' | 'appended' | 'replaced' }[] = [];
  for (const p of plans) {
    if (p.state === 'create') { writeFileSync(p.writeTo!, Buffer.from(p.after!, 'latin1'), { flag: 'wx' }); done.push({ file: p.file, did: 'created' }); }
    else if (p.state === 'append' || p.state === 'replace') { writeFileSync(p.writeTo!, Buffer.from(p.after!, 'latin1')); done.push({ file: p.file, did: p.state === 'append' ? 'appended' : 'replaced' }); }
  }
  return done;
}

// ---- diff ------------------------------------------------------------------------------------------------------------------------

interface DLine { text: string; noEol: boolean }

function dlines(text: string): DLine[] {
  if (text === '') return [];
  const parts = text.split('\n');
  const noEol = parts[parts.length - 1] !== '';
  if (!noEol) parts.pop();
  return parts.map((t, i) => ({ text: t, noEol: noEol && i === parts.length - 1 }));
}

const same = (a: DLine, b: DLine): boolean => a.text === b.text && a.noEol === b.noEol;

/** A unified-style diff of one contiguous change (an insertion or a block replacement), with 3 lines of context. Echoed lines are cleaned: file content is untrusted. */
export function unifiedDiff(name: string, before: string | null, after: string): string {
  const a = dlines(before ?? '');
  const b = dlines(after);
  let pre = 0;
  while (pre < a.length && pre < b.length && same(a[pre]!, b[pre]!)) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && same(a[a.length - 1 - suf]!, b[b.length - 1 - suf]!)) suf++;
  const ctxBefore = Math.min(3, pre);
  const ctxAfter = Math.min(3, suf);
  const show = (l: DLine, mark: string): string[] => {
    // A CR before the line break is reported by the header, not as a control character in every line.
    const t = cleanText(l.text.replace(/\r$/, ''));
    return [`${mark}${t}`, ...(l.noEol ? ['\\ No newline at end of file'] : [])];
  };
  const out: string[] = [before === null ? '--- /dev/null' : `--- a/${name}`, `+++ b/${name}`];
  const aStart = pre - ctxBefore;
  const aLen = ctxBefore + (a.length - pre - suf) + ctxAfter;
  const bLen = ctxBefore + (b.length - pre - suf) + ctxAfter;
  out.push(`@@ -${aLen === 0 ? aStart : aStart + 1},${aLen} +${bLen === 0 ? aStart : aStart + 1},${bLen} @@`);
  for (let i = pre - ctxBefore; i < pre; i++) out.push(...show(a[i]!, ' '));
  for (let i = pre; i < a.length - suf; i++) out.push(...show(a[i]!, '-'));
  for (let i = pre; i < b.length - suf; i++) out.push(...show(b[i]!, '+'));
  for (let i = a.length - suf; i < a.length - suf + ctxAfter; i++) out.push(...show(a[i]!, ' '));
  return out.join('\n');
}
