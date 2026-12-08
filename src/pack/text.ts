// Text safety for the pack. Everything that comes from a repository file, the map, an earlier role or a check is untrusted data: it is scrubbed
// of control, ANSI, bidi and invisible characters and it only ever appears inside a fenced block whose fence is longer than anything inside it.
import { escapeControl } from '../packet/sanitize.ts';

export const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * Multi-line scrub. Line endings become LF; tab is kept; every other control, escape, line-separator, bidi, zero-width or tag character
 * becomes a visible escape (`\x1b`, `‮`, ...); a lone surrogate becomes U+FFFD so the UTF-8 size the pack reports is the size it has.
 */
export function scrub(text: string): string {
  const wellFormed = text.replace(LONE_SURROGATE, '\ufffd').replace(/\r\n/g, '\n');
  return wellFormed.split('\n').map((line) => line.split('\t').map(escapeControl).join('\t')).join('\n');
}

/** One line, safe to put in the header: only plain characters, at most 64 of them. */
export function safeLabel(text: string): string {
  const s = text.replace(/[^A-Za-z0-9._:@/+-]/g, '_');
  return s.length > 64 ? `${s.slice(0, 63)}_` : s;
}

/** True when the text can be pasted into a shell command as it is. */
export const isPlainToken = (s: string): boolean => /^[A-Za-z0-9._:@/+-]{1,64}$/.test(s);

/** The longest run of backtick or tilde characters in the text. */
function longestFenceRun(text: string): number {
  let longest = 0;
  for (const m of text.matchAll(/[`~]+/g)) longest = Math.max(longest, m[0].length);
  return longest;
}

/**
 * A labelled block of data. The text is scrubbed, then wrapped in a backtick fence one longer than the longest run of backticks or tildes inside
 * it (and at least four), so nothing inside can close the block early. `label` is one of our own constants, never untrusted text.
 */
export function fence(label: string, body: string): string {
  const safe = scrub(body).replace(/\n+$/, '');
  const f = '`'.repeat(Math.max(4, longestFenceRun(safe) + 1));
  return `${f}text data:${label}\n${safe === '' ? '(empty)' : safe}\n${f}\n`;
}

const isContinuation = (b: number): boolean => (b & 0xc0) === 0x80;

/**
 * Cut scrubbed text to at most `maxBytes` of UTF-8, on a character boundary, keeping the head or the tail. `omittedBytes` is what was cut
 * (0 when nothing was). The caller words the marker, because only it knows where the rest can be read.
 */
export function capText(text: string, maxBytes: number, keep: 'head' | 'tail'): { text: string; omittedBytes: number } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, omittedBytes: 0 };
  if (keep === 'head') {
    let end = maxBytes;
    while (end > 0 && isContinuation(buf[end]!)) end--;
    return { text: buf.subarray(0, end).toString('utf8'), omittedBytes: buf.length - end };
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && isContinuation(buf[start]!)) start++;
  return { text: buf.subarray(start).toString('utf8'), omittedBytes: start };
}

/** `label: value`, or the value on indented lines below it when it spans several. */
export function field(label: string, value: string, indent = ''): string {
  const v = scrub(value);
  if (!v.includes('\n')) return `${indent}${label}: ${v}`;
  return `${indent}${label}:\n${v.split('\n').map((l) => `${indent}    ${l}`).join('\n')}`;
}

/** A list under a label; every item is scrubbed and its continuation lines are indented so an item stays one visible unit. */
export function list(label: string, items: readonly string[], indent = '', none = 'none'): string {
  if (items.length === 0) return `${indent}${label}: ${none}`;
  return `${indent}${label}:\n${items.map((i) => `${indent}  - ${scrub(i).split('\n').join(`\n${indent}    `)}`).join('\n')}`;
}

export const sortedStrings = (xs: readonly string[]): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
