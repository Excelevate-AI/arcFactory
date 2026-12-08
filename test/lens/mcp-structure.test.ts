// The MCP server has no path to project state, proved from its source: the import graph of src/lens/mcp.ts, what it may import from the
// platform, and what its modules may call. A later edit that adds a store import, a file write or a process spawn fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { TOOL_NAMES, TOOLS } from '../../src/lens/mcp.ts';

const SRC = resolve(import.meta.dirname, '..', '..', 'src');
const rel = (p: string): string => relative(SRC, p).replaceAll('\\', '/');

interface Import { spec: string; names: string[] | '*' | null }

/** Static imports and re-exports of a TypeScript source file, with the names taken from each. Dynamic import() and require() are reported separately. */
function importsOf(text: string): { imports: Import[]; dynamic: number } {
  const imports: Import[] = [];
  const noComments = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const m of noComments.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const clause = m[1]!.trim();
    const names = clause.startsWith('*') ? '*' as const : clause.startsWith('{') ? clause.replace(/[{}]/g, '').split(',').map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!).filter(Boolean) : null;
    imports.push({ spec: m[2]!, names });
  }
  for (const m of noComments.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) imports.push({ spec: m[1]!, names: null });
  const dynamic = [...noComments.matchAll(/\bimport\s*\(|\brequire\s*\(/g)].length;
  return { imports, dynamic };
}

const ALLOWED_BUILTINS: Record<string, readonly string[]> = {
  'node:fs': ['lstatSync', 'readdirSync', 'readFileSync'],
  'node:path': ['join'],
  'node:crypto': ['createHash'],
};

/** Calls that write, spawn, or reach out. None may appear anywhere in a module the server imports. */
const FORBIDDEN_CALLS = /(?<![.\w])(?:writeFile|writeFileSync|appendFile|appendFileSync|writeSync|createWriteStream|mkdir|mkdirSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|truncate|truncateSync|copyFile|copyFileSync|symlink|symlinkSync|link|linkSync|chmod|chmodSync|chown|chownSync|utimes|utimesSync|openSync|open|execFile|execFileSync|exec|execSync|spawn|spawnSync|fork|fetch|eval)\s*\(/;
const FORBIDDEN_TOKENS = /\bnew\s+Function\b|\bchild_process\b|\bprocess\.|\bglobalThis\b|\bWorker\b|\bnode:(?:net|http|https|dgram|tls|vm|worker_threads|cluster|dns|http2)\b/;

interface Analysis { modules: string[]; problems: string[] }

function analyse(entry: string): Analysis {
  const seen = new Set<string>();
  const problems: string[] = [];
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    const { imports } = importsOf(text);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, '""');
    if (/\bimport\s*\(|\brequire\s*\(/.test(code)) problems.push(`${rel(file)}: dynamic import() or require()`);
    if (FORBIDDEN_CALLS.test(code)) problems.push(`${rel(file)}: calls ${FORBIDDEN_CALLS.exec(code)![0]}`);
    if (FORBIDDEN_TOKENS.test(code)) problems.push(`${rel(file)}: uses ${FORBIDDEN_TOKENS.exec(code)![0]}`);
    for (const i of imports) {
      if (i.spec.startsWith('node:')) {
        const allowed = ALLOWED_BUILTINS[i.spec];
        if (!allowed) { problems.push(`${rel(file)}: imports ${i.spec}`); continue; }
        if (i.names === '*' || i.names === null) problems.push(`${rel(file)}: imports all of ${i.spec}`);
        else for (const n of i.names) if (!allowed.includes(n)) problems.push(`${rel(file)}: imports ${n} from ${i.spec}`);
        continue;
      }
      if (!i.spec.startsWith('.')) { problems.push(`${rel(file)}: imports package ${i.spec}`); continue; }
      const target = resolve(dirname(file), i.spec);
      if (!i.spec.endsWith('.ts')) { problems.push(`${rel(file)}: import without .ts extension ${i.spec}`); continue; }
      if (!rel(target).startsWith('lens/')) { problems.push(`${rel(file)}: imports ${rel(target)}, outside src/lens/`); continue; }
      walk(target);
    }
  };
  walk(entry);
  return { modules: [...seen].map(rel).sort(), problems };
}

test('the server\'s import graph is lens modules only: no store, run log, ledger, approvals, controller, policy or CLI module, and not the index writer', () => {
  const a = analyse(join(SRC, 'lens', 'mcp.ts'));
  assert.deepEqual(a.problems, []);
  assert.ok(a.modules.every((m) => m.startsWith('lens/')), a.modules.join(', '));
  assert.ok(!a.modules.includes('lens/persist.ts'), 'the writer is not reachable');
  assert.ok(!a.modules.includes('lens/pack.ts'), 'the pack feed is not part of the server');
  for (const forbidden of ['store', 'ledger', 'approv', 'controller', 'policy', 'cli', 'packet', 'workspace', 'bridge', 'recovery', 'checks', 'domain', 'adopt', 'pack/']) {
    assert.ok(!a.modules.some((m) => m.includes(forbidden)), `${forbidden} is not in the graph`);
  }
  // what IS in it, so a move or rename is noticed
  assert.deepEqual(a.modules, ['lens/answer.ts', 'lens/build.ts', 'lens/load.ts', 'lens/mcp.ts', 'lens/paths.ts', 'lens/query.ts', 'lens/resolve.ts', 'lens/scan-py.ts', 'lens/scan-ts.ts', 'lens/scope.ts', 'lens/text.ts', 'lens/types.ts', 'lens/walk.ts']
    .filter((m) => m !== 'lens/render.ts'));
});

test('the only platform access in the graph is three read functions of node:fs, path joining and hashing: nothing writes, spawns, or opens a connection', () => {
  const a = analyse(join(SRC, 'lens', 'mcp.ts'));
  assert.deepEqual(a.problems, []);
  const builtins = new Set<string>();
  for (const m of a.modules) for (const i of importsOf(readFileSync(join(SRC, m), 'utf8')).imports) if (i.spec.startsWith('node:')) builtins.add(`${i.spec}:${Array.isArray(i.names) ? i.names.sort().join(',') : ''}`);
  assert.deepEqual([...builtins].sort(), ['node:crypto:createHash', 'node:fs:lstatSync,readFileSync', 'node:fs:lstatSync,readFileSync,readdirSync', 'node:path:join']);
});

test('the checker itself works: it flags the index writer, the CLI command and an invented store import', () => {
  const writer = analyse(join(SRC, 'lens', 'persist.ts'));
  assert.ok(writer.problems.some((p) => /imports (?:closeSync|mkdirSync|renameSync|writeSync|rmSync|openSync) from node:fs/.test(p)), writer.problems.join('\n'));
  assert.ok(writer.problems.some((p) => /calls (?:mkdirSync|renameSync|writeSync|rmSync|openSync)\s*\(/.test(p)));
  const cli = analyse(join(SRC, 'cli', 'commands', 'lens.ts'));
  assert.ok(cli.problems.some((p) => /outside src\/lens\//.test(p)));
  const sample = "import { openRunStore } from '../store/index.ts';\nimport { writeFileSync } from 'node:fs';\nimport { execFile } from 'node:child_process';\nexport const x = () => execFile('x');\n";
  const parsed = importsOf(sample);
  assert.deepEqual(parsed.imports.map((i) => i.spec), ['../store/index.ts', 'node:fs', 'node:child_process']);
  assert.ok(FORBIDDEN_CALLS.test(sample) && FORBIDDEN_TOKENS.test(sample));
});

test('the tool set is exactly the five read-only lens tools, every one annotated read-only', () => {
  assert.deepEqual([...TOOL_NAMES], ['lens_find', 'lens_users', 'lens_blast', 'lens_route', 'lens_coverage']);
  assert.deepEqual(TOOLS.map((t) => t.name), [...TOOL_NAMES]);
  for (const t of TOOLS) {
    assert.equal(t.annotations.readOnlyHint, true, t.name);
    assert.equal(t.annotations.destructiveHint, false, t.name);
    assert.equal(t.annotations.openWorldHint, false, t.name);
    assert.equal(t.inputSchema['additionalProperties'], false, t.name);
  }
});

test('the query modules (everything but the index writer) hold no write path either', () => {
  for (const m of ['answer.ts', 'build.ts', 'load.ts', 'query.ts', 'resolve.ts', 'scan-py.ts', 'scan-ts.ts', 'walk.ts', 'paths.ts', 'scope.ts', 'text.ts', 'render.ts']) {
    const a = analyse(join(SRC, 'lens', m));
    assert.deepEqual(a.problems, [], m);
  }
});
