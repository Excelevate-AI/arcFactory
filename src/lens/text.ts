// Small pure helpers shared by the lens: hashing, canonical JSON, ordering and text that is safe to show. No file access.
import { createHash } from 'node:crypto';

export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** Code-unit order: the same on every platform and locale, unlike `localeCompare`. */
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** JSON with object keys in sorted order at every level, so equal data always gives equal bytes. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort(cmp);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

// Controls, line separators, bidi controls, zero-width and tag characters become visible escapes; a path or an identifier from a repository
// must never be able to start a line of our output or move the cursor.
const UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|\udb40[\udc00-\udfff]/g;

export function safe(text: string): string {
  return text.replace(UNSAFE, (c) => {
    const n = c.charCodeAt(0);
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (n <= 0xff) return `\\x${n.toString(16).padStart(2, '0')}`;
    return `\\u${n.toString(16).padStart(4, '0')}`;
  });
}

/** `safe` on every string (keys and values) of a JSON-like value. Returns a copy. */
export function scrubDeep(v: unknown): unknown {
  if (typeof v === 'string') return safe(v);
  if (Array.isArray(v)) return v.map(scrubDeep);
  if (typeof v === 'object' && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) Object.defineProperty(out, safe(k), { value: scrubDeep(val), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
