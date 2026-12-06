import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { initProject, loadPolicy } from '../../src/project/index.ts';
import { recipe, tempRepo } from './helpers.ts';

function snapshot(dir: string, sub: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split('\\').join('/')] = readFileSync(p, 'latin1');
    }
  };
  const root = join(dir, sub);
  if (existsSync(root)) walk(root);
  return out;
}

test('init writes a loadable recipe and reports what it created', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  const r = initProject(repo.dir, { projectId: 'proj-alpha', arcstackVersion: '1.2.3' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.value.created, ['.arcfactory/project.json', '.arcfactory/README.md']);
  assert.deepEqual(r.value.preserved, []);
  const loaded = loadPolicy(repo.dir);
  assert.equal(loaded.ok && loaded.value.projectId, 'proj-alpha');
  assert.equal(loaded.ok && loaded.value.arcstackVersion, '1.2.3');
});

test('init never overwrites an existing recipe or guidance file', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  const mine = recipe({ maxAttempts: 9 });
  repo.write('.arcfactory/project.json', mine);
  repo.write('.arcfactory/README.md', 'my own notes\n');
  const r = initProject(repo.dir, { projectId: 'other', arcstackVersion: '9.9.9' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.value.created, []);
  assert.deepEqual(r.value.preserved, ['.arcfactory/project.json', '.arcfactory/README.md']);
  assert.equal(readFileSync(join(repo.dir, '.arcfactory/project.json'), 'utf8'), mine);
  assert.equal(readFileSync(join(repo.dir, '.arcfactory/README.md'), 'utf8'), 'my own notes\n');
});

test('AF-002: an /arcstack:setup repo keeps AGENTS.md and context docs byte-identical', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('AGENTS.md', '# Agents\r\n\r\nShort index. Edited by hand \u00e9\r\n\r\n## Commands\r\n```\r\nnpm test\r\n```\r\n');
  repo.write('docs/arcstack/context.md', '# Context\nowner edits\n');
  repo.write('docs/arcstack/nested/notes.md', 'deep\n');
  repo.write('docs/adr/0001-first.md', '# ADR 1\n');
  const before = { ...snapshot(repo.dir, 'docs'), 'AGENTS.md': readFileSync(join(repo.dir, 'AGENTS.md'), 'latin1') };
  const r = initProject(repo.dir, { projectId: 'proj-alpha', arcstackVersion: '1.2.3' });
  assert.equal(r.ok, true);
  const after = { ...snapshot(repo.dir, 'docs'), 'AGENTS.md': readFileSync(join(repo.dir, 'AGENTS.md'), 'latin1') };
  assert.deepEqual(after, before);
  if (r.ok) assert.ok(r.value.created.every((p) => p.startsWith('.arcfactory/')));
});

test('init refuses an invalid recipe and writes nothing', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  const r = initProject(repo.dir, {
    projectId: 'p', arcstackVersion: 'latest', checks: [{ id: 'x', kind: 'test', command: 'npm test', args: [], timeoutMs: 1, required: true }],
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.errors.length, 2);
  assert.equal(existsSync(join(repo.dir, '.arcfactory')), false);
});

test('checks given to init are written as the owner configured them', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  const check = { id: 'unit', kind: 'test' as const, command: 'node', args: ['--test'], timeoutMs: 60000, required: true };
  assert.equal(initProject(repo.dir, { projectId: 'p', arcstackVersion: '1.0.0', checks: [check] }).ok, true);
  const loaded = loadPolicy(repo.dir);
  assert.deepEqual(loaded.ok && loaded.value.checks, [check]);
});
