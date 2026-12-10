// Offline checks over the documents: every command is in the README, every relative link resolves, and a few words are never claimed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { USAGE } from '../../src/cli/main.ts';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const DOCS = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'CHANGELOG.md', 'CONTEXT.md', 'docs/RELEASING.md', 'docs/SNAGS-AND-STATS.md', 'docs/QUICKSTART.md', 'docs/PR2-PLAN.md', 'docs/DESIGN.md', 'docs/ISOLATION.md', 'docs/SIGNING.md', 'docs/JUDGE.md', 'docs/ATTACKS.md', 'docs/GATE4-PLAN.md', 'docs/TRACEABILITY.md', '.github/pull_request_template.md'];

test('the README lists every command that the CLI usage lists', () => {
  const readme = read('README.md');
  const names = USAGE.split('\n').filter((l) => /^ {2}[a-z]/.test(l)).map((l) => l.trim().split(/\s/)[0]!);
  assert.ok(names.length >= 24, `found ${names.length} commands in the usage text`);
  for (const name of new Set(names)) assert.ok(readme.includes(`\`arcfactory ${name}`), `README does not list \`arcfactory ${name}\``);
});

test('every relative link in the README and the new documents resolves to a file, and every in-page anchor to a heading', () => {
  const slug = (h: string): string => h.toLowerCase().replace(/[`*_]/g, '').replace(/[^a-z0-9 -]/g, '').trim().replace(/ /g, '-');
  const problems: string[] = [];
  for (const rel of DOCS) {
    const text = read(rel);
    const headings = new Set([...text.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) => slug(m[1]!)));
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1]!;
      if (/^(https?:|mailto:)/.test(target)) continue;
      if (target.startsWith('#')) { if (!headings.has(target.slice(1))) problems.push(`${rel}: no heading for ${target}`); continue; }
      const [file] = target.split('#') as [string];
      if (!existsSync(resolve(dirname(join(root, rel)), file))) problems.push(`${rel}: ${target} does not exist`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the README keeps its status banner and the claim boundaries', () => {
  const readme = read('README.md');
  const top = readme.slice(0, readme.indexOf('## Proof, not vibes'));
  for (const needle of ['alpha', 'your own repositories only', 'Gate 4', 'not met', 'Not safe for client code', 'unattended', 'No merge, deploy or production path']) assert.ok(top.toLowerCase().includes(needle.toLowerCase()), `the banner lost: ${needle}`);
  for (const needle of ['What this does not prove', 'N8', 'N9', 'Gate 0', 'ADR-004', 'does **not** prove', 'Measured outcomes', 'No timing, speed, quality or cost claim is made']) assert.ok(readme.includes(needle), `the README lost: ${needle}`);
  assert.ok(readme.includes('docs/assets/pipeline.svg'));
  assert.ok(readme.includes('Text version of the figure'));
});

test('no document claims a comparison it has not measured, and the studied kit is never named', () => {
  const claim = /\b(faster|cheaper|ROI)\b/i;
  const named = new RegExp(['gene', 'sis'].join(''), 'i');
  const skip = new Set(['node_modules', '.git']);
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(md|ts|mjs|json|yml|yaml|svg|txt)$/i.test(name) || name === 'LICENSE' || name === 'NOTICE') out.push(p);
    }
    return out;
  };
  const files = walk(root);
  assert.ok(files.length > 100);
  const hits: string[] = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (named.test(text)) hits.push(`${f}: names the studied kit`);
    const rel = f.slice(root.length + 1).replace(/\\/g, '/');
    if (rel.startsWith('test/') || rel === 'LICENSE') continue;
    if (claim.test(text)) hits.push(`${rel}: ${text.match(claim)![0]}`);
  }
  assert.deepEqual(hits, []);
});
