// The module edges in docs/DESIGN.md as a failing test (a ratchet, not a rewrite): src/ may only import across modules along the edges listed here.
// A new edge is a design decision: add it to ALLOWED in the same change, say why in the commit, and update docs/DESIGN.md if the layering story changed.
// Known debt, recorded rather than hidden: boundary <-> controller is a cycle (controller imports boundary, boundary imports controller). This test does not make it worse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  adapters: ['bridge', 'checks', 'domain'],
  adopt: ['checks', 'domain', 'lens', 'packet', 'policy', 'project', 'workspace'],
  attest: ['packet', 'seal'],
  attacks: ['credproxy', 'domain', 'judge', 'pack', 'packet', 'policy', 'readiness', 'rooms', 'seal', 'secretscan', 'store'],
  boundary: ['bridge', 'controller', 'domain', 'gate0', 'packet', 'store', 'workspace'],
  bridge: ['checks', 'domain'],
  checks: ['domain', 'packet'],
  clean: ['store', 'workspace'],
  cli: ['adapters', 'adopt', 'attacks', 'attest', 'boundary', 'bridge', 'clean', 'controller', 'doctor', 'domain', 'floor', 'gate0', 'judge', 'lens', 'pack', 'packet', 'plan', 'policy', 'project', 'recovery', 'release', 'requirements', 'runner-profile', 'seal', 'snag', 'stats', 'status', 'store', 'workspace'],
  controller: ['boundary', 'bridge', 'checks', 'domain', 'judge', 'lens', 'pack', 'packet', 'plan', 'policy', 'readiness', 'requirements', 'store', 'workspace'],
  credproxy: ['rooms'],
  demo: ['boundary', 'bridge', 'checks', 'cli', 'controller', 'domain', 'floor', 'packet', 'plan', 'policy', 'project', 'recovery', 'status', 'store'],
  doctor: ['boundary', 'checks', 'domain', 'plan', 'policy', 'project', 'requirements', 'runner-profile', 'store'],
  floor: ['boundary', 'domain', 'judge', 'packet', 'plan', 'policy', 'requirements', 'status'],
  gate0: ['adapters', 'bridge', 'checks', 'controller', 'doctor', 'domain', 'packet', 'workspace'],
  judge: ['domain', 'policy', 'requirements', 'rooms', 'secretscan'],
  pack: ['checks', 'domain', 'packet', 'plan', 'policy', 'requirements'],
  packet: ['domain'],
  plan: ['domain', 'policy', 'requirements'],
  policy: ['domain'],
  project: ['domain'],
  readiness: ['domain'],
  recovery: ['controller', 'domain', 'policy', 'readiness', 'store', 'workspace'],
  release: ['domain', 'packet', 'policy', 'status'],
  requirements: ['adopt', 'domain', 'packet', 'plan', 'policy'],
  riskscreen: ['seal'],
  'runner-profile': ['credproxy', 'domain', 'rooms', 'secretscan'],
  seal: ['domain'],
  snag: ['packet'],
  stats: ['domain'],
  status: ['boundary', 'domain', 'judge', 'packet', 'plan', 'policy', 'requirements'],
  store: ['domain', 'seal'],
  workspace: ['domain'],
};

function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) sources(p, out); else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Every cross-module import in src/, as `from -> to` pairs with one example file each. Static and re-export `from '...'`, bare `import '...'` and `import('...')` are all read. */
function edges(): Map<string, Map<string, string>> {
  const modules = new Set(readdirSync(SRC).map((n) => n.replace(/\.ts$/, '')));
  const top = (f: string): string => relative(SRC, f).split(sep)[0]!.replace(/\.ts$/, '');
  const found = new Map<string, Map<string, string>>();
  for (const f of sources(SRC)) {
    const a = top(f);
    for (const m of readFileSync(f, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      const rel = relative(SRC, resolve(dirname(f), m[1]!));
      if (rel.startsWith('..')) continue;
      const b = rel.split(sep)[0]!.replace(/\.ts$/, '');
      if (a === b || !modules.has(b)) continue;
      if (!found.has(a)) found.set(a, new Map());
      if (!found.get(a)!.has(b)) found.get(a)!.set(b, relative(SRC, f));
    }
  }
  return found;
}

test('src/ imports across modules only along the recorded edges (a new edge is a design decision: add it to ALLOWED on purpose)', () => {
  const unlisted: string[] = [];
  for (const [from, tos] of edges()) {
    const ok = new Set(ALLOWED[from] ?? []);
    for (const [to, example] of tos) if (!ok.has(to)) unlisted.push(`${from} -> ${to} (for example ${example})`);
  }
  assert.deepEqual(unlisted, [], 'new module edge(s); if intended, add them to ALLOWED in this file and update docs/DESIGN.md');
});

test('hard rules from docs/DESIGN.md: domain imports no other module, lens is self-contained, and only cli and demo may import cli', () => {
  const found = edges();
  assert.deepEqual([...(found.get('domain') ?? new Map()).keys()], [], 'domain is the shared vocabulary and depends on nothing else');
  assert.deepEqual([...(found.get('lens') ?? new Map()).keys()], [], 'lens imports only node built-ins and other lens modules');
  const importsCli = [...found].filter(([from, tos]) => tos.has('cli') && from !== 'cli' && from !== 'demo').map(([from]) => from);
  assert.deepEqual(importsCli, [], 'cli is the integrator; nothing below it imports it');
  const domainsAbove = [...found].filter(([from, tos]) => ['policy', 'packet', 'readiness', 'project', 'seal', 'stats', 'workspace'].includes(from) && [...tos.keys()].some((t) => !['domain', 'seal'].includes(t)));
  assert.deepEqual(domainsAbove.map(([f]) => f), [], 'leaf modules import domain only');
});

test('ALLOWED has no stale rows: every listed edge still exists (delete an edge here when the import goes away, so the ratchet tightens)', () => {
  const found = edges();
  const stale: string[] = [];
  for (const [from, tos] of Object.entries(ALLOWED)) for (const to of tos) if (!found.get(from)?.has(to)) stale.push(`${from} -> ${to}`);
  assert.deepEqual(stale, []);
});
