/**
 * arcStack was renamed from estack. Until the plugin and installed projects move together this is
 * the ONE place that knows the old identifiers; it only rewrites names, it never routes.
 */
const LEGACY: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![A-Za-z0-9])estack(?![A-Za-z0-9])/g, 'arcstack'],   // command, skill name, .estack/ dir, /estack
  [/(?<![A-Za-z0-9])eStack(?![A-Za-z0-9])/g, 'arcStack'],
];

export interface Migrated<T = unknown> { value: T; migrated: string[] }

/** Returns a rewritten deep copy of untrusted input plus a `$.path: old -> new` note per changed string. */
export function migrateLegacyIdentifiers(raw: unknown): Migrated {
  const migrated: string[] = [];
  const walk = (v: unknown, path: string): unknown => {
    if (typeof v === 'string') {
      let out = v;
      for (const [re, to] of LEGACY) out = out.replace(re, to);
      if (out !== v) migrated.push(`${path}: ${v} -> ${out}`);
      return out;
    }
    if (Array.isArray(v)) return v.map((e, i) => walk(e, `${path}[${i}]`));
    if (typeof v === 'object' && v !== null) {
      const o: Record<string, unknown> = {};
      for (const [k, e] of Object.entries(v)) o[k] = walk(e, `${path}.${k}`);
      return o;
    }
    return v;
  };
  const value = walk(raw, '$');
  return { value, migrated };
}
