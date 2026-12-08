// Our own token scan for TypeScript and JavaScript. It is NOT a parser: it finds top-level declarations, import/export statements and
// call sites by looking at tokens and bracket depth. It never evaluates anything. Limits are listed in docs/LENS.md; the main ones:
// no type resolution, no destructured top-level names, class members are not symbols, a regular-expression literal after `)` or `}` may be read as
// division, JSX text containing quotes can confuse the rest of that line.
import type { Binding, RawFile, SymbolKind } from './types.ts';

interface Tok { k: 'id' | 'str' | 'num' | 'p' | 'tpl' | 're'; v: string; line: number; depth: number }

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const isIdStart = (c: string): boolean => /[A-Za-z_$]/.test(c) || (c.charCodeAt(0) > 127 && !/[\s\u00a0\u2028\u2029\ufeff]/.test(c));
const isIdPart = (c: string): boolean => /[A-Za-z0-9_$]/.test(c) || (c.charCodeAt(0) > 127 && !/[\s\u00a0\u2028\u2029\ufeff]/.test(c));

/** Tokens of one source text (LF line endings). Comments and the inside of strings, templates and regular expressions are dropped. */
export function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let depth = 0;
  const push = (k: Tok['k'], v: string, at: number, d = depth): void => { toks.push({ k, v, line: at, depth: d }); };

  /** Skip a template literal body starting after the opening backtick; returns the index after the closing backtick. */
  const skipTemplate = (from: number): number => {
    let j = from;
    while (j < n) {
      const c = src[j]!;
      if (c === '\\') { if (src[j + 1] === '\n') line++; j += 2; continue; }
      if (c === '\n') { line++; j++; continue; }
      if (c === '`') return j + 1;
      if (c === '$' && src[j + 1] === '{') { j = skipBraces(j + 2); continue; }
      j++;
    }
    return j;
  };
  /** Skip a `${ ... }` expression body (after the `{`), including nested strings and templates. */
  const skipBraces = (from: number): number => {
    let j = from;
    let d = 1;
    while (j < n && d > 0) {
      const c = src[j]!;
      if (c === '\n') { line++; j++; continue; }
      if (c === '{') { d++; j++; continue; }
      if (c === '}') { d--; j++; continue; }
      if (c === '`') { j = skipTemplate(j + 1); continue; }
      if (c === '"' || c === "'") {
        j++;
        while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
        if (src[j] === c) j++;
        continue;
      }
      j++;
    }
    return j;
  };

  if (src.startsWith('#!')) { while (i < n && src[i] !== '\n') i++; }
  while (i < n) {
    const c = src[i]!;
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\v' || c === '\f' || c === '\u00a0' || c === '\ufeff' || c === '\u2028' || c === '\u2029') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const start = line;
      let v = '';
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) {
          const nx = src[i + 1]!;
          if (nx === '\n') { line++; i += 2; continue; }
          v += nx === c || nx === '\\' ? nx : `\\${nx}`;
          i += 2;
          continue;
        }
        v += src[i]!;
        i++;
      }
      if (src[i] === c) i++;
      push('str', v, start);
      continue;
    }
    if (c === '`') {
      const start = line;
      i = skipTemplate(i + 1);
      push('tpl', '', start);
      continue;
    }
    if (c === '/') {
      const prev = toks[toks.length - 1];
      const regexOk = !prev || (prev.k === 'p' && prev.v !== ')' && prev.v !== ']' && prev.v !== '}') || (prev.k === 'id' && REGEX_AFTER_WORD.has(prev.v));
      if (regexOk) {
        let j = i + 1;
        let inClass = false;
        let ok = false;
        while (j < n && src[j] !== '\n') {
          const d = src[j]!;
          if (d === '\\') { j += 2; continue; }
          if (d === '[') inClass = true;
          else if (d === ']') inClass = false;
          else if (d === '/' && !inClass) { ok = true; break; }
          j++;
        }
        if (ok) { push('re', '', line); i = j + 1; continue; }
      }
      push('p', '/', line);
      i++;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src[j]!)) j++;
      push('id', src.slice(i, j), line);
      i = j;
      continue;
    }
    if (c >= '0' && c <= '9') {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(src[j]!)) j++;
      push('num', src.slice(i, j), line);
      i = j;
      continue;
    }
    if (c === '=' && src[i + 1] === '>') { push('p', '=>', line); i += 2; continue; }
    if (c === '?' && src[i + 1] === '.' && !/[0-9]/.test(src[i + 2] ?? '')) { push('p', '?.', line); i += 2; continue; }
    if (c === '.' && src[i + 1] === '.' && src[i + 2] === '.') { push('p', '...', line); i += 3; continue; }
    if (c === '(' || c === '[' || c === '{') { push('p', c, line, depth); depth++; i++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth = Math.max(0, depth - 1); push('p', c, line, depth); i++; continue; }
    push('p', c, line);
    i++;
  }
  return toks;
}

const KEYWORDS_NOT_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'super', 'import', 'require', 'void', 'delete', 'throw', 'new', 'class', 'with', 'do', 'else', 'in', 'of', 'instanceof',
]);
const MODIFIERS = new Set(['static', 'public', 'private', 'protected', 'readonly', 'async', 'override', 'get', 'set', 'abstract', 'declare']);
const CONTINUING_OPS = new Set(['=', ',', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '?', ':', '<', '>', '=>', '.', '?.', '...']);
const CONTINUING_WORDS = new Set(['extends', 'implements', 'new', 'typeof', 'instanceof', 'in', 'of', 'return', 'export', 'default', 'declare', 'abstract', 'async', 'await', 'yield', 'throw', 'case', 'else', 'as', 'keyof', 'readonly']);

interface RawImport { spec: string; kind: 'import' | 'require' | 'dynamic' | 'export-from' | 'export-all'; line: number; typeOnly?: true; bindings: Binding[]; reexports?: Array<{ imported: string; exported: string }> }

export function scanTs(src: string): Omit<RawFile, 'path' | 'lang' | 'hash'> {
  const T = tokenize(src);
  const imports: RawImport[] = [];
  const symbols = new Map<string, { name: string; kind: SymbolKind; line: number; exported: boolean }>();
  const exportsList: Array<{ name: string; local: string | null }> = [];
  const consumed = new Set<number>();
  let dynamicUnresolved = 0;

  const isP = (i: number, v: string): boolean => T[i]?.k === 'p' && T[i]!.v === v;
  const isId = (i: number, v?: string): boolean => T[i]?.k === 'id' && (v === undefined || T[i]!.v === v);

  const addSymbol = (name: string, kind: SymbolKind, line: number, exported: boolean): void => {
    const have = symbols.get(name);
    // Overloads and merged declarations are one definition: the first one stands, and a later `export` upgrades it.
    if (have) { if (exported) have.exported = true; return; }
    symbols.set(name, { name, kind, line, exported });
  };

  /** Tokens strictly inside the brackets that open at `open` (which holds `{`, `(` or `[`), and the index after the closer. */
  const group = (open: number): { inner: Tok[]; after: number } => {
    const d = T[open]!.depth;
    let j = open + 1;
    while (j < T.length && !(T[j]!.k === 'p' && T[j]!.depth === d && (T[j]!.v === '}' || T[j]!.v === ')' || T[j]!.v === ']'))) j++;
    return { inner: T.slice(open + 1, j), after: j + 1 };
  };

  /** Split a token run at commas that sit at the run's own level. */
  const pieces = (toks: Tok[]): Tok[][] => {
    const out: Tok[][] = [];
    let cur: Tok[] = [];
    const base = toks.length > 0 ? Math.min(...toks.map((t) => t.depth)) : 0;
    for (const t of toks) {
      if (t.k === 'p' && t.v === ',' && t.depth === base) { out.push(cur); cur = []; } else cur.push(t);
    }
    if (cur.length > 0) out.push(cur);
    return out.filter((p) => p.length > 0);
  };

  /** `{ a, b as c, type d }` items as `[imported, local]` pairs. */
  const nameList = (toks: Tok[]): Array<[string, string]> => pieces(toks).flatMap((p): Array<[string, string]> => {
    let q = p.filter((t) => t.k === 'id' || t.k === 'str');
    if (q.length >= 2 && q[0]!.v === 'type' && q[1]!.v !== 'as') q = q.slice(1);
    if (q.length === 0) return [];
    const imported = q[0]!.v;
    const asAt = q.findIndex((t, idx) => idx > 0 && t.k === 'id' && t.v === 'as');
    const local = asAt >= 0 && q[asAt + 1] ? q[asAt + 1]!.v : imported;
    return [[imported, local]];
  });

  const startsStatement = (i: number): boolean => {
    const t = T[i]!;
    if (t.depth !== 0) return false;
    const prev = T[i - 1];
    if (!prev) return true;
    if (prev.k === 'p' && (prev.v === ';' || prev.v === '}')) return true;
    if (prev.line < t.line) {
      if (prev.k === 'p' && CONTINUING_OPS.has(prev.v)) return false;
      if (prev.k === 'id' && CONTINUING_WORDS.has(prev.v)) return false;
      return true;
    }
    return false;
  };

  // ---- statements -------------------------------------------------------------------------------------------------------------

  const requireCallAt = (i: number): { spec: string; end: number } | null => (isId(i, 'require') && isP(i + 1, '(') && T[i + 2]?.k === 'str' && isP(i + 3, ')') ? { spec: T[i + 2]!.v, end: i + 4 } : null);

  function parseImport(i: number): number {
    let j = i + 1;
    if (isP(j, '(') || isP(j, '.')) return i + 1; // dynamic import or import.meta: handled by the call pass
    let typeOnly = false;
    if (isId(j, 'type') && (T[j + 1]?.k === 'id' ? T[j + 1]!.v !== 'from' || T[j + 2]?.k !== 'str' : isP(j + 1, '{') || isP(j + 1, '*'))) { typeOnly = true; j++; }
    const line = T[i]!.line;
    if (T[j]?.k === 'str') {
      imports.push({ spec: T[j]!.v, kind: 'import', line, bindings: [] });
      return j + 1;
    }
    if (isId(j) && isP(j + 1, '=')) {
      // import x = require('y')
      const r = requireCallAt(j + 2);
      if (r) { consumed.add(j + 2); imports.push({ spec: r.spec, kind: 'require', line, bindings: [{ local: T[j]!.v, imported: '*' }] }); return r.end; }
      return j + 2;
    }
    const bindings: Binding[] = [];
    let guard = 0;
    while (j < T.length && !isId(j, 'from') && guard++ < 4000) {
      if (isP(j, '{')) {
        const g = group(j);
        for (const [imported, local] of nameList(g.inner)) bindings.push({ local, imported });
        j = g.after;
        continue;
      }
      if (isP(j, '*') && isId(j + 1, 'as') && isId(j + 2)) { bindings.push({ local: T[j + 2]!.v, imported: '*' }); j += 3; continue; }
      if (isId(j) && !isId(j, 'from')) { bindings.push({ local: T[j]!.v, imported: 'default' }); j++; continue; }
      j++;
    }
    if (isId(j, 'from') && T[j + 1]?.k === 'str') {
      imports.push({ spec: T[j + 1]!.v, kind: 'import', line, ...(typeOnly ? { typeOnly: true as const } : {}), bindings });
      return j + 2;
    }
    return i + 1;
  }

  function parseExport(i: number): number {
    let j = i + 1;
    const line = T[i]!.line;
    let typeOnly = false;
    if (isId(j, 'type') && (isP(j + 1, '{') || isP(j + 1, '*'))) { typeOnly = true; j++; }
    if (isP(j, '*')) {
      let alias: string | null = null;
      let k = j + 1;
      if (isId(k, 'as') && isId(k + 1)) { alias = T[k + 1]!.v; k += 2; }
      if (isId(k, 'from') && T[k + 1]?.k === 'str') {
        const spec = T[k + 1]!.v;
        imports.push(alias
          ? { spec, kind: 'export-from', line, ...(typeOnly ? { typeOnly: true as const } : {}), bindings: [], reexports: [{ imported: '*', exported: alias }] }
          : { spec, kind: 'export-all', line, ...(typeOnly ? { typeOnly: true as const } : {}), bindings: [] });
        return k + 2;
      }
      return j + 1;
    }
    if (isP(j, '{')) {
      const g = group(j);
      const list = nameList(g.inner);
      if (isId(g.after, 'from') && T[g.after + 1]?.k === 'str') {
        imports.push({ spec: T[g.after + 1]!.v, kind: 'export-from', line, ...(typeOnly ? { typeOnly: true as const } : {}), bindings: [], reexports: list.map(([imported, exported]) => ({ imported, exported })) });
        return g.after + 2;
      }
      for (const [local, name] of list) exportsList.push({ name, local });
      return g.after;
    }
    if (isId(j, 'default')) return parseDefault(j + 1, line);
    if (isP(j, '=') || isId(j, 'as') || isId(j, 'import')) return j + 1;
    return parseDecl(j, true, false);
  }

  function parseDefault(j: number, line: number): number {
    const anon = (kind: SymbolKind): void => { addSymbol('default', kind, line, true); exportsList.push({ name: 'default', local: 'default' }); };
    let k = j;
    while (isId(k, 'declare') || isId(k, 'abstract') || isId(k, 'async')) k++;
    if (isId(k, 'function') || isId(k, 'class') || isId(k, 'interface')) {
      const nameAt = isP(k + 1, '*') ? k + 2 : k + 1;
      const named = isId(nameAt) && !isId(nameAt, 'extends') && !isId(nameAt, 'implements') && !isP(nameAt, '(');
      if (named) { exportsList.push({ name: 'default', local: T[nameAt]!.v }); return parseDecl(j, true, true); }
      anon(isId(k, 'class') ? 'class' : 'function');
      return k + 1;
    }
    if (isId(j) && !isId(j, 'new') && !isId(j, 'await') && (j + 1 >= T.length || isP(j + 1, ';') || T[j + 1]!.line > T[j]!.line)) {
      exportsList.push({ name: 'default', local: T[j]!.v });
      return j + 1;
    }
    anon(isP(j, '(') || isId(j, 'async') ? 'function' : 'value');
    return j;
  }

  function parseDecl(start: number, exported: boolean, isDefault: boolean): number {
    let j = start;
    while (isId(j, 'declare') || isId(j, 'abstract') || isId(j, 'async')) j++;
    const t = T[j];
    if (!t || t.k !== 'id') return start + 1;
    const here = (name: string, kind: SymbolKind, at: number): void => { addSymbol(name, kind, T[at]!.line, exported || isDefault); };
    switch (t.v) {
      case 'function': {
        const at = isP(j + 1, '*') ? j + 2 : j + 1;
        if (isId(at)) here(T[at]!.v, 'function', at);
        return at + 1;
      }
      case 'class':
        if (isId(j + 1) && !isId(j + 1, 'extends') && !isId(j + 1, 'implements')) here(T[j + 1]!.v, 'class', j + 1);
        return j + 2;
      case 'interface':
        if (isId(j + 1)) here(T[j + 1]!.v, 'interface', j + 1);
        return j + 2;
      case 'type':
        if (isId(j + 1) && (isP(j + 2, '=') || isP(j + 2, '<'))) here(T[j + 1]!.v, 'type', j + 1);
        return j + 2;
      case 'enum':
        if (isId(j + 1)) here(T[j + 1]!.v, 'enum', j + 1);
        return j + 2;
      case 'namespace':
      case 'module':
        if (isId(j + 1)) here(T[j + 1]!.v, 'namespace', j + 1);
        return j + 2;
      case 'const': case 'let': case 'var': {
        if (t.v === 'const' && isId(j + 1, 'enum') && isId(j + 2)) { here(T[j + 2]!.v, 'enum', j + 2); return j + 3; }
        return parseDeclarators(j + 1, exported);
      }
      default:
        return start + 1;
    }
  }

  function parseDeclarators(start: number, exported: boolean): number {
    let j = start;
    for (let guard = 0; guard < 64; guard++) {
      if (isId(j) && !isId(j, 'of') && !isId(j, 'in')) {
        const name = T[j]!.v;
        // const x = require('y') is an import binding, not a definition.
        const r = isP(j + 1, '=') ? requireCallAt(j + 2) : null;
        if (r) { consumed.add(j + 2); imports.push({ spec: r.spec, kind: 'require', line: T[j]!.line, bindings: [{ local: name, imported: '*' }] }); }
        else addSymbol(name, 'const', T[j]!.line, exported);
        j++;
      } else if (isP(j, '{') || isP(j, '[')) {
        const g = group(j);
        if (isP(j, '{') && isP(g.after, '=')) {
          const r = requireCallAt(g.after + 1);
          if (r) {
            consumed.add(g.after + 1);
            imports.push({ spec: r.spec, kind: 'require', line: T[j]!.line, bindings: pieces(g.inner).flatMap((p): Binding[] => {
              const ids = p.filter((t) => t.k === 'id');
              if (ids.length === 0) return [];
              return [{ local: (ids[1] ?? ids[0])!.v, imported: ids[0]!.v }];
            }) });
          }
        }
        j = g.after; // destructured names are not recorded as symbols
      } else return j;
      // Skip to the next declarator: a comma at statement level followed by `name =` or `name :`.
      let k = j;
      let found = -1;
      while (k < T.length && T[k]!.depth >= 0 && k - j < 4000) {
        const x = T[k]!;
        if (x.depth === 0 && x.k === 'p' && x.v === ';') break;
        if (x.depth === 0 && x.k === 'p' && x.v === ',' && T[k + 1]?.k === 'id' && (isP(k + 2, '=') || isP(k + 2, ':'))) { found = k; break; }
        if (k > j && x.depth === 0 && startsStatement(k) && x.k === 'id' && /^(?:const|let|var|function|class|import|export|interface|type|enum|if|for|while|return|declare|abstract|async|namespace|module)$/.test(x.v)) break;
        k++;
      }
      if (found < 0) return j;
      j = found + 1;
    }
    return j;
  }

  function parseCommonJsExport(i: number): number {
    // exports.x = ...   module.exports.x = ...   module.exports = { a, b: c }   module.exports = name
    let j = i;
    if (isId(j, 'module') && isP(j + 1, '.') && isId(j + 2, 'exports')) j += 2;
    else if (!isId(j, 'exports')) return i + 1;
    if (isP(j + 1, '.') && isId(j + 2) && isP(j + 3, '=')) {
      const name = T[j + 2]!.v;
      addSymbol(name, 'value', T[j + 2]!.line, true);
      exportsList.push({ name, local: name });
      return j + 4;
    }
    if (isP(j + 1, '=') && j > i) {
      if (isP(j + 2, '{')) {
        const g = group(j + 2);
        for (const p of pieces(g.inner)) {
          if (p.length === 1 && p[0]!.k === 'id') exportsList.push({ name: p[0]!.v, local: p[0]!.v });
          else if (p.length >= 3 && p[0]!.k === 'id' && p[1]!.k === 'p' && p[1]!.v === ':') exportsList.push({ name: p[0]!.v, local: p.length === 3 && p[2]!.k === 'id' ? p[2]!.v : null });
        }
        return g.after;
      }
      if (isId(j + 2) && (j + 3 >= T.length || isP(j + 3, ';') || T[j + 3]!.line > T[j + 2]!.line)) { exportsList.push({ name: 'default', local: T[j + 2]!.v }); return j + 3; }
      addSymbol('default', 'value', T[j]!.line, true);
      exportsList.push({ name: 'default', local: 'default' });
      return j + 2;
    }
    return i + 1;
  }

  for (let i = 0; i < T.length;) {
    const t = T[i]!;
    if (t.k === 'id' && startsStatement(i)) {
      if (t.v === 'import') { i = parseImport(i); continue; }
      if (t.v === 'export') { i = parseExport(i); continue; }
      if ((t.v === 'module' && isP(i + 1, '.') && isId(i + 2, 'exports')) || (t.v === 'exports' && (isP(i + 1, '.') || isP(i + 1, '=')))) { i = Math.max(parseCommonJsExport(i), i + 1); continue; }
      if (/^(?:function|class|const|let|var|interface|type|enum|declare|abstract|async|namespace)$/.test(t.v)) {
        const next = parseDecl(i, false, false);
        i = Math.max(next, i + 1);
        continue;
      }
    }
    i++;
  }

  // ---- calls, dynamic imports and the remaining require() calls (any depth) --------------------------------------------------------
  const rawCalls: Array<{ name: string; qual?: string; line: number }> = [];
  for (let i = 0; i < T.length; i++) {
    const t = T[i]!;
    if (t.k !== 'id') continue;
    const prev = T[i - 1];
    const afterDot = prev !== undefined && prev.k === 'p' && (prev.v === '.' || prev.v === '?.');
    if (t.v === 'import' && isP(i + 1, '(') && !afterDot) {
      if (T[i + 2]?.k === 'str' && (isP(i + 3, ')') || isP(i + 3, ','))) imports.push({ spec: T[i + 2]!.v, kind: 'dynamic', line: t.line, bindings: [] });
      else dynamicUnresolved++;
      continue;
    }
    if (t.v === 'require' && isP(i + 1, '(') && !afterDot) {
      if (consumed.has(i)) continue;
      if (T[i + 2]?.k === 'str' && isP(i + 3, ')')) imports.push({ spec: T[i + 2]!.v, kind: 'require', line: t.line, bindings: [] });
      else dynamicUnresolved++;
      continue;
    }
    if (!isP(i + 1, '(') || afterDot || KEYWORDS_NOT_CALLS.has(t.v)) {
      // ns.name(  where ns is not itself preceded by a dot
      if (isP(i + 1, '.') && isId(i + 2) && isP(i + 3, '(') && !afterDot) rawCalls.push({ name: T[i + 2]!.v, qual: t.v, line: T[i + 2]!.line });
      continue;
    }
    if (prev && prev.k === 'id' && (prev.v === 'function' || prev.v === 'class' || prev.v === 'interface')) continue;
    if (prev && prev.k === 'p' && prev.v === '*' && T[i - 2]?.k === 'id' && T[i - 2]!.v === 'function') continue;
    // A method or function declaration looks like a call; it is followed by `{` or a `:` return type and sits at the start of a member.
    const g = group(i + 1);
    const after = T[g.after];
    const atMemberStart = !prev || (prev.k === 'p' && (prev.v === '{' || prev.v === '}' || prev.v === ';')) || (prev.k === 'id' && MODIFIERS.has(prev.v));
    if (atMemberStart && after && after.k === 'p' && (after.v === '{' || after.v === ':')) continue;
    rawCalls.push({ name: t.v, line: t.line });
  }

  // ---- keep only calls that could resolve: a local top-level symbol, an import binding, or a call through a namespace binding -------------
  const bindingLocals = new Set(imports.flatMap((m) => m.bindings.map((b) => b.local)));
  const namespaceLocals = new Set(imports.flatMap((m) => m.bindings.filter((b) => b.imported === '*').map((b) => b.local)));
  const calls = new Map<string, { name: string; qual?: string; lines: number[] }>();
  for (const c of rawCalls) {
    const keep = c.qual === undefined ? symbols.has(c.name) || bindingLocals.has(c.name) : namespaceLocals.has(c.qual);
    if (!keep) continue;
    const key = `${c.qual ?? ''}\u0000${c.name}`;
    const have = calls.get(key);
    if (have) { if (have.lines.length < 10 && !have.lines.includes(c.line)) have.lines.push(c.line); } else calls.set(key, { name: c.name, ...(c.qual !== undefined ? { qual: c.qual } : {}), lines: [c.line] });
  }

  for (const e of exportsList) { const s = e.local === null ? undefined : symbols.get(e.local); if (s) s.exported = true; }
  return {
    imports: imports.map((m) => ({ ...m })),
    symbols: [...symbols.values()].map((s) => ({ ...s })),
    exports: exportsList,
    calls: [...calls.values()],
    dynamicUnresolved,
  };
}
