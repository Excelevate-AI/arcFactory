// A small HTML tokenizer and tree builder, enough for the markup the floor emits (and for noticing when hostile text has broken out of it).
// It is deliberately strict where a browser is forgiving: an unclosed or mismatched tag is an error, so a test sees malformed output.
export interface El { tag: string; attrs: Record<string, string>; attrNames: string[]; children: Array<El | string>; parent: El | null }

const VOID = new Set(['meta', 'link', 'br', 'hr', 'img', 'input', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr', 'path', 'circle']);
const RAW = new Set(['script', 'style']);

export function parseHtml(src: string): { root: El; errors: string[]; doctype: string | null } {
  const root: El = { tag: '#root', attrs: {}, attrNames: [], children: [], parent: null };
  const errors: string[] = [];
  let cur = root;
  let i = 0;
  let doctype: string | null = null;
  const text = (t: string) => { if (t !== '') cur.children.push(t); };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) { text(src.slice(i)); break; }
    text(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) { const e = src.indexOf('-->', lt); if (e === -1) { errors.push('unterminated comment'); break; } i = e + 3; continue; }
    if (src.startsWith('<!', lt)) { const e = src.indexOf('>', lt); doctype = src.slice(lt + 2, e); i = e + 1; continue; }
    if (src[lt + 1] === '/') {
      const e = src.indexOf('>', lt);
      const name = src.slice(lt + 2, e).trim().toLowerCase();
      if (cur.tag !== name) errors.push(`closing </${name}> while <${cur.tag}> is open`);
      else cur = cur.parent!;
      i = e + 1; continue;
    }
    // open tag: name, attributes (quoted, unquoted or bare), optional self-close
    let j = lt + 1;
    const nameM = /^[A-Za-z][A-Za-z0-9-]*/.exec(src.slice(j));
    if (!nameM) { errors.push(`stray "<" at ${lt}`); text('<'); i = lt + 1; continue; }
    const tag = nameM[0].toLowerCase();
    j += nameM[0].length;
    const el: El = { tag, attrs: {}, attrNames: [], children: [], parent: cur };
    for (;;) {
      while (/\s/.test(src[j] ?? '')) j++;
      if (j >= src.length) { errors.push('unterminated tag'); break; }
      if (src[j] === '>') { j++; break; }
      if (src[j] === '/' && src[j + 1] === '>') { j += 2; break; }
      const a = /^[^\s=>/"']+/.exec(src.slice(j));
      if (!a) { errors.push(`bad attribute near "${src.slice(j, j + 20)}"`); j++; continue; }
      const name = a[0].toLowerCase();
      j += a[0].length;
      let value = '';
      if (src[j] === '=') {
        j++;
        const q = src[j];
        if (q === '"' || q === "'") { const e = src.indexOf(q, j + 1); value = src.slice(j + 1, e); j = e + 1; }
        else { const u = /^[^\s>]*/.exec(src.slice(j))!; value = u[0]; j += u[0].length; errors.push(`unquoted attribute ${name}`); }
      }
      el.attrNames.push(name);
      el.attrs[name] = decode(value);
    }
    cur.children.push(el);
    i = j;
    if (VOID.has(tag)) continue;
    if (RAW.has(tag)) {
      const close = src.indexOf(`</${tag}>`, i);
      if (close === -1) { errors.push(`unterminated <${tag}>`); break; }
      el.children.push(src.slice(i, close));
      i = close + tag.length + 3;
      continue;
    }
    cur = el;
  }
  if (cur !== root) errors.push(`<${cur.tag}> is never closed`);
  return { root, errors, doctype };
}

export function decode(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot);/g, (_m, g: string) => {
    if (g === 'amp') return '&'; if (g === 'lt') return '<'; if (g === 'gt') return '>'; if (g === 'quot') return '"';
    return String.fromCodePoint(g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10));
  });
}

export function walk(el: El, f: (e: El) => void): void {
  f(el);
  for (const c of el.children) if (typeof c !== 'string') walk(c, f);
}
export function all(root: El, tag?: string): El[] {
  const out: El[] = [];
  walk(root, (e) => { if (e.tag !== '#root' && (tag === undefined || e.tag === tag)) out.push(e); });
  return out;
}
export function textOf(el: El, skip: ReadonlySet<string> = new Set(['script', 'style'])): string {
  return el.children.map((c) => (typeof c === 'string' ? decode(c) : skip.has(c.tag) ? '' : textOf(c, skip))).join('');
}
/** Text a screen reader would read for an element's own name: aria-label, else its text. */
export function accessibleName(el: El, byId: Map<string, El>): string {
  const lb = el.attrs['aria-labelledby'];
  if (lb !== undefined) return lb.split(/\s+/).map((id) => { const t = byId.get(id); return t ? textOf(t) : ''; }).join(' ').trim();
  const al = el.attrs['aria-label'];
  if (al !== undefined && al.trim() !== '') return al.trim();
  return textOf(el).replace(/\s+/g, ' ').trim();
}
