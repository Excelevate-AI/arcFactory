import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportProject, withRun } from './helpers.ts';
import { readdirSync } from 'node:fs';

const DEST = 'docs/arcfactory/packets';

async function exported(opts: { ed25519: boolean }) {
  const h = withRun();
  h.io.env['ARCFACTORY_KEY_MODE'] = 'acl';
  const dest = exportProject(h);
  const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(ran.code, 0, ran.err + ran.out);
  if (opts.ed25519) {
    assert.equal((await h.run('keys', 'init')).code, 0);
    assert.equal((await h.run('keys', 'select', 'ed25519')).code, 0);
  }
  const r = await h.run('packet', 'export', DEST, '--as', 'richard', '--yes');
  assert.equal(r.code, 0, r.err + r.out);
  const dir = join(dest, readFileSyncDir(dest));
  return { h, r, dir };
}
const readFileSyncDir = (dest: string): string => readdirSync(dest)[0]!;

test('with Ed25519 selected, export writes a signed in-toto attestation, lists it in the manifest, and attest verify accepts it', async () => {
  const { h, r, dir } = await exported({ ed25519: true });
  try {
    assert.match(r.out, /attestation\.intoto\.json is an in-toto statement in a DSSE envelope/);
    assert.ok(existsSync(join(dir, 'attestation.intoto.json')));
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: { path: string }[] };
    assert.ok(manifest.files.some((f) => f.path === 'attestation.intoto.json'));
    const v = await h.run('attest', 'verify', dir);
    assert.equal(v.code, 0, v.err + v.out);
    assert.match(v.out, /^VERIFIED: attestation\.intoto\.json is signed by Ed25519 key [0-9a-f]{16} and proof-packet\.json and proof-packet\.md match it \(manifest\.json is not covered\)/);
    assert.match(v.out, /not a SLSA claim/);
    // The envelope's keyid is an unsigned label: relabelling it changes nothing about who verified, and the output never prints it.
    const envPath = join(dir, 'attestation.intoto.json');
    const env = JSON.parse(readFileSync(envPath, 'utf8')) as { signatures: { keyid: string }[] };
    env.signatures[0]!.keyid = 'deadbeefdeadbeef';
    writeFileSync(envPath, JSON.stringify(env));
    const relabelled = await h.run('attest', 'verify', dir);
    assert.equal(relabelled.code, 0, relabelled.err);
    assert.doesNotMatch(relabelled.out, /deadbeef/);
    writeFileSync(join(dir, 'proof-packet.md'), `${readFileSync(join(dir, 'proof-packet.md'), 'utf8')}\nedited\n`);
    const bad = await h.run('attest', 'verify', dir);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /NOT VERIFIED: proof-packet\.md does not match/);
  } finally { h.cleanup(); }
});

test('with HMAC (the default) export writes no attestation and says why', async () => {
  const { h, r, dir } = await exported({ ed25519: false });
  try {
    assert.equal(existsSync(join(dir, 'attestation.intoto.json')), false);
    assert.match(r.out, /No attestation was written: this project signs with HMAC/);
  } finally { h.cleanup(); }
});
