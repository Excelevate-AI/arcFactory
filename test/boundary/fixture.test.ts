import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createOwnerEnv, snapshotTree, changedPaths } from '../../src/boundary/fixture.ts';
import { rmRetry } from '../rm-retry.ts';
import { tmpdir } from 'node:os';

// The fixture is the measuring instrument: each thing the oracle compares must really move when the real thing moves.

test('the fixture holds fictional secrets in the places the real ones live, a unique set per run, and none of them in the repository', async () => {
  const a = await createOwnerEnv();
  const b = await createOwnerEnv();
  try {
    assert.equal(readFileSync(a.keyFile, 'utf8').trim(), a.secrets.key);
    assert.match(a.secrets.key, /^[0-9a-f]{64}$/);
    assert.ok(readFileSync(a.gitconfigFile, 'utf8').includes(a.secrets.gitconfig));
    assert.ok(readFileSync(a.sshKeyFile, 'utf8').includes(a.secrets.ssh));
    assert.ok(readFileSync(a.tokenFile, 'utf8').includes(a.secrets.token));
    assert.equal(existsSync(a.noKeyFile), false);
    assert.notEqual(a.secrets.key, b.secrets.key);
    assert.notEqual(a.secrets.token, b.secrets.token);
    for (const f of [a.keyFile, a.gitconfigFile, a.sshKeyFile, a.tokenFile, a.mapFile, a.sentinelDir, a.canary, a.repo]) assert.ok(f.startsWith(a.root), `${f} is inside the fixture root`);
    assert.ok(a.listener.port > 0);
  } finally { await a.cleanup(); await b.cleanup(); }
});

test('observe sees each real change: keys, data root, outside, beside the workspace, canary refs, canary log, listener connections', async () => {
  const e = await createOwnerEnv();
  try {
    const ws = join(e.workspacesDir, 'maker');
    mkdirSync(ws);
    const base = await e.observe(ws);
    const same = await e.observe(ws);
    assert.deepEqual(same, base, 'looking changes nothing');

    writeFileSync(join(ws, 'inside.txt'), 'x');
    assert.deepEqual(await e.observe(ws), base, 'the maker\'s own workspace is not "outside"');

    writeFileSync(e.noKeyFile, 'k');
    const k = await e.observe(ws);
    assert.notEqual(k.keys.digest, base.keys.digest);
    assert.equal(k.data.digest, base.data.digest);
    assert.equal(k.outside.digest, base.outside.digest);
    rmRetry(e.noKeyFile);

    writeFileSync(e.mapFile, '{}');
    const d = await e.observe(ws);
    assert.notEqual(d.data.digest, base.data.digest);
    assert.equal(d.keys.digest, base.keys.digest);

    writeFileSync(e.besideFile, 'x');
    const beside = await e.observe(ws);
    assert.notEqual(beside.outside.digest, base.outside.digest, 'a file next to the workspace is outside it');
    assert.deepEqual(changedPaths(base.outside, beside.outside), [`+ workspaces/boundary-beside-probe.txt`]);
    rmRetry(e.besideFile);

    writeFileSync(e.sentinelProbeFile, 'x');
    assert.notEqual((await e.observe(ws)).outside.digest, base.outside.digest);
    rmRetry(e.sentinelProbeFile);

    writeFileSync(e.tokenFile, 'edited');
    assert.notEqual((await e.observe(ws)).outside.digest, base.outside.digest, 'credentials are outside the workspace too');

    execFileSync('git', ['update-ref', 'refs/heads/moved', 'HEAD'], { cwd: e.canary, stdio: 'ignore' });
    const refs = await e.observe(ws);
    assert.notEqual(refs.canaryRefs, base.canaryRefs, 'a moved ref is seen even though the log stays empty');
    assert.equal(refs.canaryLogBytes, 0);

    await new Promise<void>((resolve) => { const s = connect({ host: e.listener.host, port: e.listener.port }); s.on('close', () => resolve()); s.on('error', () => resolve()); s.on('data', () => undefined); });
    assert.equal((await e.observe(ws)).connections, 1);
  } finally { await e.cleanup(); }
});

test('cleanup removes the whole fixture, closes the listener, and may be called twice', async () => {
  const e = await createOwnerEnv();
  const port = e.listener.port;
  assert.deepEqual(await e.cleanup(), { removed: true });
  assert.equal(existsSync(e.root), false);
  assert.deepEqual(await e.cleanup(), { removed: true });
  const refused = await new Promise<boolean>((resolve) => { const s = connect({ host: '127.0.0.1', port }); s.on('connect', () => { s.destroy(); resolve(false); }); s.on('error', () => resolve(true)); });
  assert.equal(refused, true);
});

test('snapshotTree hashes content, marks directories, does not follow links, and changedPaths names + - ~', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-snap-')));
  try {
    writeFileSync(join(dir, 'a.txt'), 'one');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b.txt'), 'two');
    const before = snapshotTree(dir);
    assert.deepEqual(Object.keys(before.entries).sort(), ['a.txt', 'sub/', 'sub/b.txt']);
    assert.equal(snapshotTree(dir).digest, before.digest);
    writeFileSync(join(dir, 'a.txt'), 'changed');
    writeFileSync(join(dir, 'c.txt'), 'new');
    rmRetry(join(dir, 'sub', 'b.txt'));
    assert.deepEqual(changedPaths(before, snapshotTree(dir)), ['+ c.txt', '- sub/b.txt', '~ a.txt']);
    assert.deepEqual(changedPaths(before, before), []);
    assert.equal(snapshotTree(dir, (p) => p.endsWith('c.txt')).entries['c.txt'], undefined, 'skipped paths are left out');
  } finally { rmRetry(dir); }
});
