// D14 / D20 / D15 at the CLI seam: untrusted text is sanitized on every surface; links cannot redirect an export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failureText } from '../../src/cli/errors.ts';
import { exportProject, withRun } from './helpers.ts';

test('failureText masks secrets and escapes control characters in every field, so an error cannot forge a line', () => {
  const t = failureText({
    error: 'run failed: token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nstage: forged\u001b[31m', stage: 'run', workChanged: 'no',
    next: 'see -----BEGIN RSA PRIVATE KEY-----\nMIIEabcSECRETBODY\n-----END RSA PRIVATE KEY-----\nnext: forged',
  });
  assert.ok(!t.includes('ghp_abcdef') && !t.includes('SECRETBODY'));
  assert.equal(t.split('\n').length, 6, t);
  assert.ok(!/\u001b/.test(t));
  assert.equal(t.split('\n').filter((l) => l.startsWith('stage:')).length, 1);
});

test('an approved destination whose parent directory is a symlink out of the repository is refused before anything is written', { skip: process.platform === 'win32' }, async () => {
  const h = withRun();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'arcf-outside-')));
  try {
    const dest = exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    renameSync(join(h.repo.root, 'docs', 'arcfactory'), join(outside, 'arcfactory'));
    symlinkSync(join(outside, 'arcfactory'), join(h.repo.root, 'docs', 'arcfactory'), 'dir');
    const ex = await h.run('packet', 'export', dest, '--as', 'richard', '--yes');
    assert.notEqual(ex.code, 0);
    assert.match(ex.err, /resolves outside the repository/);
    assert.deepEqual(readdirSync(outside, { recursive: true }).map(String).filter((n) => n.includes('S1-')), []);
  } finally { rmSync(outside, { recursive: true, force: true }); h.cleanup(); }
});
