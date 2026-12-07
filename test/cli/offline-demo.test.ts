// NFR-02: `arcfactory demo` needs no network. Run it inside a fresh, empty network namespace (`unshare -rn`: no
// interfaces, loopback down) and require exit 0. Skipped, with the reason shown, where the kernel will not allow that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../../bin/arcfactory.mjs', import.meta.url));

function noNetworkSkipReason(): string | false {
  if (process.platform !== 'linux') return `no network namespaces on ${process.platform}; this test needs Linux unshare(1)`;
  const probe = spawnSync('unshare', ['-rn', 'true'], { encoding: 'utf8' });
  if (probe.error) return `unshare(1) is not available: ${probe.error.message}`;
  if (probe.status !== 0) return `unshare -rn is not permitted here (exit ${String(probe.status)}): ${probe.stderr.trim()}`;
  return false;
}
const skip = noNetworkSkipReason();

test('the sandbox really has no network: a connection to loopback fails inside `unshare -rn`', { skip }, () => {
  const script = "const net=require('node:net');const s=net.connect({host:'127.0.0.1',port:9});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',(e)=>{console.log('ERR '+e.code);process.exit(0)});";
  const r = spawnSync('unshare', ['-rn', process.execPath, '-e', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ERR (ENETUNREACH|ECONNREFUSED|EADDRNOTAVAIL)/);
  assert.doesNotMatch(r.stdout, /CONNECTED/);
});

test('arcfactory demo runs end to end with no network at all and exits 0', { skip, timeout: 240_000 }, () => {
  const r = spawnSync('unshare', ['-rn', process.execPath, BIN, 'demo'], {
    encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '' }, maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `${r.stdout.slice(-2000)}\n${r.stderr}`);
  assert.match(r.stdout, /RESULT: PASS: all \d+ assertions held\./);
});
