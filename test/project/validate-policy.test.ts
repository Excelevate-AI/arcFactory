import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPolicy } from '../../src/project/index.ts';
import { tempRepo } from './helpers.ts';

function errorsFor(doc: unknown): string[] {
  const repo = tempRepo();
  try {
    repo.write('.arcfactory/project.json', JSON.stringify(doc));
    const r = loadPolicy(repo.dir);
    assert.equal(r.ok, false, 'expected the recipe to be refused');
    return r.ok ? [] : r.errors;
  } finally { repo.cleanup(); }
}
const base = { projectId: 'p', arcstackVersion: '1.0.0' };
const check = { id: 'unit', command: 'node', timeoutMs: 1000 };

test('projectId and arcstackVersion are required; the pin must be an exact version', () => {
  assert.deepEqual(errorsFor({}), [
    'projectId: required, a non-empty string',
    'arcstackVersion: required, an exact pinned version such as "1.2.3"',
  ]);
  assert.deepEqual(errorsFor({ ...base, arcstackVersion: '^1.0.0' }), [
    'arcstackVersion: required, an exact pinned version such as "1.2.3"',
  ]);
});

test('unknown keys are rejected at the top level and inside a check', () => {
  assert.deepEqual(errorsFor({ ...base, allowPsuh: true, checks: [{ ...check, shell: true }] }), [
    'checks[0].shell: unknown key',
    'allowPsuh: unknown key',
  ]);
});

test('every problem is reported at once', () => {
  const errs = errorsFor({
    projectId: '', arcstackVersion: 'latest', maxAttempts: 0, allowPush: 'yes',
    exportDestinations: 'docs', checks: [{ id: 'a', command: 'node', timeoutMs: 0 }],
  });
  assert.equal(errs.length, 6);
  assert.ok(errs.includes('maxAttempts: must be a positive integer'));
  assert.ok(errs.includes('allowPush: must be true or false'));
  assert.ok(errs.includes('exportDestinations: must be an array of non-empty strings'));
  assert.ok(errs.includes('checks[0].timeoutMs: must be a positive integer (milliseconds)'));
});

test('shell strings are refused: command is an executable and args are an array', () => {
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...check, command: 'npm test' }] }), [
    'checks[0].command: "npm test" looks like a shell string; give the executable in command and its arguments in args',
  ]);
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...check, command: 'npm test && npm run lint' }] }).length, 1);
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...check, command: 'node', args: 'a b' }] }), [
    'checks[0].args: must be an array of non-empty strings',
  ]);
});

test('an absolute executable path may contain spaces and parentheses', () => {
  const repo = tempRepo();
  try {
    repo.write('.arcfactory/project.json', JSON.stringify({
      ...base, checks: [{ ...check, command: 'C:\\Program Files (x86)\\Tool\\tool.exe' }],
    }));
    assert.equal(loadPolicy(repo.dir).ok, true);
  } finally { repo.cleanup(); }
});

test('duplicate check ids and escaping cwd are refused', () => {
  assert.deepEqual(errorsFor({ ...base, checks: [check, { ...check, command: 'tsc' }] }), [
    'checks[1].id: duplicate check id "unit"',
  ]);
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...check, cwd: '../elsewhere' }] }), [
    'checks[0].cwd: must stay inside the repository (relative, no "..")',
  ]);
});

test('an absolute path with an apostrophe is a path, but a shell operator in it is not', () => {
  const repo = tempRepo();
  try {
    repo.write('.arcfactory/project.json', JSON.stringify({ ...base, checks: [{ ...check, command: "C:\\Users\\O'Brien\\bin\\tool.exe" }] }));
    assert.equal(loadPolicy(repo.dir).ok, true);
    repo.write('.arcfactory/project.json', JSON.stringify({ ...base, checks: [{ ...check, command: '/usr/bin/tool && rm -rf x' }] }));
    assert.equal(loadPolicy(repo.dir).ok, false);
  } finally { repo.cleanup(); }
});

test('AF-035: releaseAuthority is a string; a non-string is refused and an empty or blank one means nobody is named', () => {
  assert.deepEqual(errorsFor({ ...base, releaseAuthority: 42 }), ['releaseAuthority: must be a string naming the person who may authorize release']);
  const repo = tempRepo();
  try {
    repo.write('.arcfactory/project.json', JSON.stringify({ ...base, releaseAuthority: '  Dana Owner ' }));
    const named = loadPolicy(repo.dir);
    assert.ok(named.ok);
    assert.equal(named.value.releaseAuthority, 'Dana Owner');
    repo.write('.arcfactory/project.json', JSON.stringify({ ...base, releaseAuthority: '   ' }));
    const blank = loadPolicy(repo.dir);
    assert.ok(blank.ok);
    assert.equal(blank.value.releaseAuthority, undefined);
  } finally { repo.cleanup(); }
});

test('AF-022: a ci check may bind provider, workflow and maxAgeMs; the block is refused on other kinds and when malformed', () => {
  const ci = { id: 'ci', kind: 'ci', command: 'ci', timeoutMs: 1000 };
  const repo = tempRepo();
  try {
    repo.write('.arcfactory/project.json', JSON.stringify({ ...base, checks: [{ ...ci, ci: { provider: 'github', workflow: 'build.yml', maxAgeMs: 600000 } }] }));
    const good = loadPolicy(repo.dir);
    assert.ok(good.ok, good.ok ? '' : good.errors.join(';'));
    assert.deepEqual(good.value.checks[0]!.ci, { provider: 'github', workflow: 'build.yml', maxAgeMs: 600000 });
  } finally { repo.cleanup(); }
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...check, ci: { provider: 'github' } }] }), ['checks[0].ci: only a check of kind "ci" may carry a ci block']);
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...ci, ci: { workflow: 'x' } }] }), ['checks[0].ci.provider: required, a non-empty string']);
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...ci, ci: { provider: 'g', workflow: '', maxAgeMs: 0, extra: 1 } }] }), [
    'checks[0].ci.extra: unknown key', 'checks[0].ci.workflow: must be a non-empty string', 'checks[0].ci.maxAgeMs: must be a positive integer (milliseconds)',
  ]);
  assert.deepEqual(errorsFor({ ...base, checks: [{ ...ci, ci: 'github' }] }), ['checks[0].ci: must be an object']);
});

test('maxSpendUsd is optional and must be a positive number of dollars', () => {
  for (const bad of [0, -1, '5', 1e9, Number.NaN]) assert.deepEqual(errorsFor({ ...base, maxSpendUsd: bad }), ['maxSpendUsd: must be a positive number of US dollars, at most 100000']);
  const repo = tempRepo();
  try {
    repo.write('.arcfactory/project.json', JSON.stringify({ ...base, maxSpendUsd: 2.5 }));
    const r = loadPolicy(repo.dir);
    assert.ok(r.ok && r.value.maxSpendUsd === 2.5);
  } finally { repo.cleanup(); }
});
