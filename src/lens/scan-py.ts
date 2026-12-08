// Our own line scan for Python. It blanks comments and the inside of strings, joins continuation lines into logical lines, and then reads
// `def`, `class`, `import` and call shapes from the text. It does not parse Python and never runs it. Limits are listed in docs/LENS.md; the main
// ones: only unindented `def` and `class` are symbols (not those under `if`, `try` or `with`), assignments are not symbols, the literal inside
// `__import__("x")` or `importlib.import_module("x")` is blanked so a dynamic import is counted but never resolved, and a local variable
// that shadows a top-level name is not noticed.
import type { Binding, RawFile } from './types.ts';

interface Logical { line: number; indent: number; text: string }

/** Logical lines with comments removed and string contents replaced by nothing (the quotes stay). Line numbers are physical. */
export function logicalLines(src: string): Logical[] {
  const out: Logical[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let cur = '';
  let startLine = 1;
  let indent = 0;
  let atStart = true;
  let depth = 0;
  const flush = (): void => {
    if (cur.trim() !== '') out.push({ line: startLine, indent, text: cur.trim() });
    cur = '';
    atStart = true;
  };
  while (i < n) {
    const c = src[i]!;
    if (atStart) {
      // Leading whitespace of a logical line gives its indent; blank and comment-only lines do not start one.
      let j = i;
      let w = 0;
      while (j < n && (src[j] === ' ' || src[j] === '\t' || src[j] === '\f')) { w++; j++; }
      if (j >= n) break;
      if (src[j] === '\n') { line++; i = j + 1; continue; }
      if (src[j] === '#') { while (j < n && src[j] !== '\n') j++; i = j; continue; }
      indent = w;
      startLine = line;
      atStart = false;
      i = j;
      continue;
    }
    if (c === '\n') {
      line++;
      i++;
      if (depth > 0) { cur += ' '; continue; }
      flush();
      continue;
    }
    if (c === '\\' && src[i + 1] === '\n') { line++; i += 2; cur += ' '; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '"' || c === "'") {
      const triple = src[i + 1] === c && src[i + 2] === c;
      if (triple) {
        i += 3;
        while (i < n && !(src[i] === c && src[i + 1] === c && src[i + 2] === c)) {
          if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
          if (src[i] === '\n') line++;
          i++;
        }
        i += 3;
        cur += `${c}${c}${c}${c}${c}${c}`;
        continue;
      }
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i++; } i++; }
      if (src[i] === c) i++;
      cur += `${c}${c}`;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
    cur += c;
    i++;
  }
  flush();
  return out;
}

const ID = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const DEF = new RegExp(String.raw`^(?:async\s+)?def\s+(${ID})`, 'u');
const CLASS = new RegExp(String.raw`^class\s+(${ID})`, 'u');
const FROM = new RegExp(String.raw`^from\s+(\.*)\s*(${ID}(?:\s*\.\s*${ID})*)?\s+import\s+(.+)$`, 'u');
const IMPORT = /^import\s+(.+)$/u;
const CALL = new RegExp(String.raw`(?<![\p{L}\p{N}_.])(${ID}(?:\.${ID})*)\s*\(`, 'gu');
const NOT_CALLS = new Set(['if', 'elif', 'while', 'for', 'in', 'and', 'or', 'not', 'is', 'return', 'yield', 'await', 'assert', 'del', 'raise', 'lambda', 'print', 'with', 'except', 'else', 'try', 'finally', 'class', 'def', 'async', 'from', 'import', 'as', 'pass', 'global', 'nonlocal']);

const dotted = (s: string): string => s.replace(/\s+/g, '');

export function scanPy(src: string): Omit<RawFile, 'path' | 'lang' | 'hash'> {
  const lines = logicalLines(src);
  const imports: Array<{ spec: string; kind: 'import' | 'from' | 'from-star'; line: number; nested?: true; bindings: Binding[] }> = [];
  const symbols = new Map<string, { name: string; kind: 'function' | 'class'; line: number; exported: boolean }>();
  const rawCalls: Array<{ qual?: string; name: string; line: number }> = [];
  let dynamicUnresolved = 0;

  for (const l of lines) {
    for (const seg of l.text.split(';')) {
      const s = seg.trim();
      if (s === '') continue;
      const nested = l.indent > 0 ? { nested: true as const } : {};
      let m: RegExpExecArray | null;
      let declName: string | null = null;
      if (l.indent === 0 && (m = DEF.exec(s))) {
        declName = m[1]!;
        if (!symbols.has(declName)) symbols.set(declName, { name: declName, kind: 'function', line: l.line, exported: !declName.startsWith('_') });
      } else if (l.indent === 0 && (m = CLASS.exec(s))) {
        declName = m[1]!;
        if (!symbols.has(declName)) symbols.set(declName, { name: declName, kind: 'class', line: l.line, exported: !declName.startsWith('_') });
      } else if ((m = FROM.exec(s))) {
        const spec = `${m[1]!}${dotted(m[2] ?? '')}`;
        const names = m[3]!.replace(/[()]/g, ' ').trim();
        if (names === '*') imports.push({ spec, kind: 'from-star', line: l.line, ...nested, bindings: [] });
        else {
          const bindings: Binding[] = [];
          for (const part of names.split(',')) {
            const p = part.trim().split(/\s+as\s+/u);
            if (p[0] && new RegExp(`^${ID}$`, 'u').test(p[0])) bindings.push({ local: (p[1]?.trim() || p[0]), imported: p[0] });
          }
          imports.push({ spec, kind: 'from', line: l.line, ...nested, bindings });
        }
      } else if ((m = IMPORT.exec(s))) {
        for (const part of m[1]!.split(',')) {
          const p = part.trim().split(/\s+as\s+/u);
          const mod = dotted(p[0] ?? '');
          if (!new RegExp(`^${ID}(?:\\.${ID})*$`, 'u').test(mod)) continue;
          imports.push({ spec: mod, kind: 'import', line: l.line, ...nested, bindings: [{ local: p[1] ? p[1].trim() : mod, imported: '*' }] });
        }
        continue;
      }
      if (/__import__\s*\(|import_module\s*\(/.test(s)) dynamicUnresolved++;
      CALL.lastIndex = 0;
      let c: RegExpExecArray | null;
      let first = true;
      while ((c = CALL.exec(s))) {
        const chain = c[1]!;
        if (first && declName !== null && chain === declName) { first = false; continue; }
        first = false;
        const at = chain.lastIndexOf('.');
        const name = at < 0 ? chain : chain.slice(at + 1);
        if (at < 0 && NOT_CALLS.has(name)) continue;
        rawCalls.push({ name, ...(at >= 0 ? { qual: chain.slice(0, at) } : {}), line: l.line });
      }
    }
  }

  const bindingLocals = new Set(imports.flatMap((m) => m.bindings.map((b) => b.local)));
  const calls = new Map<string, { name: string; qual?: string; lines: number[] }>();
  for (const c of rawCalls) {
    // A call through `pkg.mod` can only resolve when `pkg.mod` (or its first part, for `import pkg`) is an import binding.
    const keep = c.qual === undefined ? symbols.has(c.name) || bindingLocals.has(c.name) : bindingLocals.has(c.qual);
    if (!keep) continue;
    const key = `${c.qual ?? ''}\u0000${c.name}`;
    const have = calls.get(key);
    if (have) { if (have.lines.length < 10 && !have.lines.includes(c.line)) have.lines.push(c.line); } else calls.set(key, { name: c.name, ...(c.qual !== undefined ? { qual: c.qual } : {}), lines: [c.line] });
  }
  return {
    imports,
    symbols: [...symbols.values()],
    exports: [],
    calls: [...calls.values()],
    dynamicUnresolved,
  };
}
