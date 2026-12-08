// A tiny reader for the YAML subset our workflow files use: block mappings, block sequences, plain/quoted scalars, `[a, b]` flow lists and `|` / `>`
// block scalars. It exists so a test can read a workflow's structure with no dependency and no network. It rejects what it does not understand
// (tabs, anchors, multi-document files) instead of guessing, so a workflow that outgrows it fails the test loudly.
export type Yaml = string | Yaml[] | { [key: string]: Yaml };

const indentOf = (l: string): number => l.length - l.trimStart().length;

export function parseYaml(text: string): Yaml {
  if (/\t/.test(text.replace(/^.*#.*$/gm, ''))) throw new Error('tabs are not valid YAML indentation');
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  const skip = (): void => { while (i < lines.length && (lines[i]!.trim() === '' || lines[i]!.trimStart().startsWith('#'))) i++; };

  const scalar = (raw: string): Yaml => {
    const t = raw.trim();
    if (t.startsWith('[') && t.endsWith(']')) return t.slice(1, -1).split(',').map((x) => x.trim()).filter((x) => x !== '').map((x) => unquote(x));
    if (/^[&*!]/.test(t)) throw new Error(`unsupported YAML construct: ${t}`);
    return unquote(t.replace(/\s+#.*$/, ''));
  };
  const unquote = (t: string): string => (/^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t);

  function block(): Yaml {
    skip();
    const l = lines[i];
    if (l === undefined) return '';
    return l.trimStart().startsWith('- ') || l.trim() === '-' ? seq(indentOf(l)) : map(indentOf(l));
  }

  function value(rest: string | undefined, parent: number): Yaml {
    if (rest === undefined || rest.trim() === '' || rest.trim().startsWith('#')) {
      skip();
      const next = lines[i];
      if (next === undefined) return '';
      const ind = indentOf(next);
      if (ind > parent || (ind === parent && next.trimStart().startsWith('- '))) return block();
      return '';
    }
    if (/^[|>][+-]?$/.test(rest.trim())) {
      const body: string[] = [];
      let base = -1;
      while (i < lines.length && (lines[i]!.trim() === '' || indentOf(lines[i]!) > parent)) {
        const l = lines[i]!;
        if (l.trim() !== '' && base < 0) base = indentOf(l);
        body.push(l.trim() === '' ? '' : l.slice(base));
        i++;
      }
      return `${body.join('\n').replace(/\n+$/, '')}\n`;
    }
    return scalar(rest);
  }

  function map(indent: number): Yaml {
    const out: { [key: string]: Yaml } = {};
    for (;;) {
      skip();
      const l = lines[i];
      if (l === undefined || indentOf(l) < indent) break;
      if (indentOf(l) > indent) throw new Error(`unexpected indentation at line ${i + 1}: ${l}`);
      if (l.trimStart().startsWith('- ')) break;
      const m = /^([^\s:#][^:]*?):(?:\s+(.*))?$/.exec(l.trim());
      if (!m) throw new Error(`cannot read line ${i + 1}: ${l}`);
      const key = unquote(m[1]!);
      if (Object.hasOwn(out, key)) throw new Error(`duplicate key "${key}" at line ${i + 1}`);
      i++;
      out[key] = value(m[2], indent);
    }
    return out;
  }

  function seq(indent: number): Yaml {
    const out: Yaml[] = [];
    for (;;) {
      skip();
      const l = lines[i];
      if (l === undefined || indentOf(l) !== indent || !l.trimStart().startsWith('- ')) break;
      const content = l.trimStart().slice(2);
      if (/^[^\s:#'"[][^:]*:(\s|$)/.test(content)) {
        lines[i] = `${' '.repeat(indent + 2)}${content}`;
        out.push(map(indent + 2));
      } else { i++; out.push(scalar(content)); }
    }
    return out;
  }

  const doc = block();
  skip();
  if (i < lines.length) throw new Error(`could not read line ${i + 1}: ${lines[i]}`);
  return doc;
}

export type YMap = { [key: string]: Yaml };
export const asMap = (y: Yaml | undefined, what: string): YMap => {
  if (y === undefined || typeof y === 'string' || Array.isArray(y)) throw new Error(`${what} is not a mapping`);
  return y;
};
export const asList = (y: Yaml | undefined, what: string): Yaml[] => {
  if (!Array.isArray(y)) throw new Error(`${what} is not a list`);
  return y;
};
