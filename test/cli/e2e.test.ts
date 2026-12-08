import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeHarness, mapJson, recipeJson } from './helpers.ts';

const BIN = fileURLToPath(new URL('../../bin/arcfactory.mjs', import.meta.url));

function child(h: ReturnType<typeof makeHarness>, args: string[], input?: string) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: h.repo.root, encoding: 'utf8', input: input ?? '',
    env: { PATH: process.env['PATH'], HOME: h.stateRoot, XDG_STATE_HOME: h.stateRoot, LOCALAPPDATA: h.stateRoot },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('a real child process runs "arcfactory status": one plain screen, exit 0, no warnings on stderr', () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    h.write('docs/arcfactory/map.json', mapJson());
    const r = child(h, ['status']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.match(r.out, /^ARCFACTORY STATUS: proj-cli/);
    assert.match(r.out, /No run state yet for this project: no run has started\./);
    assert.match(r.out, /Plan revision 1: PROPOSAL, not approved/);
    assert.equal(/\u001b/.test(r.out), false);
  } finally { h.cleanup(); }
});

test('a real child process reports usage errors with exit 3 and failures with the error shape and exit 1', () => {
  const h = makeHarness();
  try {
    const unknown = child(h, ['frobnicate']);
    assert.equal(unknown.code, 3);
    assert.match(unknown.err, /unknown command "frobnicate"/);
    const failed = child(h, ['status']);
    assert.equal(failed.code, 1);
    assert.match(failed.err, /^error: \.arcfactory\/project\.json not found[\s\S]*\nstage: status\nwork changed: no\ncandidate: none\nnext: /);
  } finally { h.cleanup(); }
});

test('a real child process never takes piped input as an approval', () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    h.write('docs/arcfactory/map.json', mapJson());
    const r = child(h, ['plan', 'approve', '--as', 'richard'], 'yes\n');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: approval of revision 1 was not confirmed/);
  } finally { h.cleanup(); }
});
