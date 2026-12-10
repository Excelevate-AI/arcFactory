// Adapted from VeriFact (MIT, same author). See NOTICE.

/**
 * Strict canonical JSON for anything that is signed: object keys sorted by UTF-16 code units, no whitespace, JSON string and number
 * encoding. It fails closed (throws `TypeError`) on whatever is not plain JSON data: `undefined`, functions, symbols, bigint,
 * NaN and Infinity, sparse array holes, cycles, and objects that are not plain (Date, Map, class instances).
 *
 * Not the same function as `canonicalJson` in `src/domain/digest.ts`: that one is lenient (it drops `undefined`, stringifies a Date) and is
 * the one the HMAC approvals are bound to. Use this one for new signed payloads.
 */
export function canonicalize(value: unknown): string {
  return encode(value, new Set());
}

function encode(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonical JSON: non-finite number');
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new TypeError(`canonical JSON: unsupported type ${typeof value}`);
  }
  const obj = value as object;
  if (seen.has(obj)) throw new TypeError('canonical JSON: cyclic structure');
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      // An explicit index loop: Array.prototype.map skips holes and join() renders them as "", which is not valid JSON.
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) throw new TypeError('canonical JSON: sparse array hole');
        items.push(encode((obj as unknown[])[i], seen));
      }
      return `[${items.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(obj) as unknown;
    if (proto !== Object.prototype && proto !== null) throw new TypeError('canonical JSON: only plain objects are allowed');
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(rec[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}
