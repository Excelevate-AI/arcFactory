import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectArcstackSetup } from '../../src/project/index.ts';
import { tempRepo } from './helpers.ts';

test('an empty repo has no setup artifacts', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  const s = detectArcstackSetup(repo.dir);
  assert.deepEqual(s.artifacts, [
    { id: 'agents', present: false, path: null, legacy: false },
    { id: 'context', present: false, path: null, legacy: false },
    { id: 'adr', present: false, path: null, legacy: false },
    { id: 'workdir', present: false, path: null, legacy: false },
  ]);
  assert.equal(s.setupComplete, false);
  assert.deepEqual(s.commands.checks, []);
  assert.deepEqual(s.commands.unknowns, ['AGENTS.md not found, so no command recipe could be read']);
});

test('arcstack paths are found and are not legacy', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('AGENTS.md', '# Agents\n');
  repo.write('docs/arcstack/context.md', 'x');
  repo.write('docs/adr/0001.md', 'x');
  const s = detectArcstackSetup(repo.dir);
  assert.deepEqual(s.artifacts.map((a) => [a.id, a.path, a.legacy]), [
    ['agents', 'AGENTS.md', false], ['context', 'docs/arcstack', false], ['adr', 'docs/adr', false], ['workdir', null, false],
  ]);
  assert.equal(s.setupComplete, true);
});

test('legacy estack paths are accepted and flagged', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('AGENTS.md', '# Agents\n');
  repo.write('docs/estack/context.md', 'x');
  repo.write('docs/adr/0001.md', 'x');
  repo.write('.estack/log.md', 'x');
  const s = detectArcstackSetup(repo.dir);
  assert.deepEqual(s.artifacts.map((a) => [a.id, a.path, a.legacy]), [
    ['agents', 'AGENTS.md', false], ['context', 'docs/estack', true], ['adr', 'docs/adr', false], ['workdir', '.estack', true],
  ]);
  assert.equal(s.setupComplete, true);
});

test('a fenced commands section yields check suggestions and explicit unknowns', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('AGENTS.md', [
    '# Agents', '', 'Intro text with `npm install` inline that is not a recipe.', '',
    '## Commands', '', '```sh',
    '# run these before pushing',
    'test: npm test',
    'npx tsc --noEmit',
    'npm run lint',
    'npm test && npm run build',
    'make $TARGET',
    '```', '', '## Other', '```', 'rm -rf /', '```', '',
  ].join('\n'));
  const { commands } = detectArcstackSetup(repo.dir);
  assert.deepEqual(commands.checks, [
    { id: 'test', kind: 'test', command: 'npm', args: ['test'], source: 'AGENTS.md:9' },
    { id: 'typecheck', kind: 'typecheck', command: 'npx', args: ['tsc', '--noEmit'], source: 'AGENTS.md:10' },
    { id: 'lint', kind: 'lint', command: 'npm', args: ['run', 'lint'], source: 'AGENTS.md:11' },
  ]);
  assert.deepEqual(commands.unknowns, [
    'AGENTS.md:12 "npm test && npm run build" uses shell syntax; configure each step as its own check',
    'AGENTS.md:13 "make $TARGET" uses shell syntax; configure each step as its own check',
  ]);
});

test('a fence whose info string is "commands" counts, and a missing section is reported as unknown', (t) => {
  const repo = tempRepo(); t.after(repo.cleanup);
  repo.write('AGENTS.md', '# Agents\n\n```commands\nnode --test\n```\n');
  assert.deepEqual(detectArcstackSetup(repo.dir).commands.checks, [
    { id: 'test', kind: 'test', command: 'node', args: ['--test'], source: 'AGENTS.md:4' },
  ]);
  repo.write('AGENTS.md', '# Agents\n\nNo commands here.\n');
  const none = detectArcstackSetup(repo.dir).commands;
  assert.deepEqual(none.checks, []);
  assert.deepEqual(none.unknowns, ['AGENTS.md has no fenced commands section']);
});
