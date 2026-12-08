import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { approvalKeyFile, createApprovalKey, openApprovalSigner, openApprovalVerifier } from '../../src/store/index.ts';

function root() {
  const dir = mkdtempSync(path.join(tmpdir(), 'af-key-'));
  const stateDir = path.join(dir, 'arcfactory', 'projects', 'proj-ab12cd34');
  return { dir, stateDir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const fixedBytes = (b: number) => (n: number) => new Uint8Array(n).fill(b);
/** The explicit creation step, then a signer: nothing signs without it (N10). */
function signerWithNewKey(stateDir: string, byte: number) {
  assert.ok(createApprovalKey({ stateDir, randomBytes: fixedBytes(byte) }).ok);
  const s = openApprovalSigner({ stateDir });
  assert.ok(s.ok);
  return s.value;
}
const approval = { id: 'a1', approver: 'richard', action: 'export_packet', target: '/x', scope: 'slice:S1', runId: 'r1', grantedAt: 't0', expiresAt: 't1' };

test('the key lives outside the state dir and the workspaces dir, is created by the explicit step with mode 0600, and is never replaced', { }, () => {
  const r = root();
  try {
    const file = approvalKeyFile({ stateDir: r.stateDir });
    assert.equal(file, path.join(r.dir, 'arcfactory', 'keys', 'proj-ab12cd34.key'));
    assert.ok(!file.startsWith(r.stateDir) && !file.startsWith(`${r.stateDir}-workspaces`));
    assert.equal(existsSync(file), false);
    const signer = signerWithNewKey(r.stateDir, 7);
    assert.equal(readFileSync(file, 'utf8').trim(), '07'.repeat(32));
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(createApprovalKey({ stateDir: r.stateDir, randomBytes: fixedBytes(9) }).ok, false, 'creation never replaces an existing key');
    const again = openApprovalSigner({ stateDir: r.stateDir });
    assert.ok(again.ok);
    assert.equal(again.value.sign(approval), signer.sign(approval), 'the existing key is kept, not replaced');
  } finally { r.done(); }
});

test('a signature verifies only for exactly the signed value, under the same project key', () => {
  const r = root();
  try {
    const s = { value: signerWithNewKey(r.stateDir, 1) };
    const mac = s.value.sign(approval);
    const v = openApprovalVerifier({ stateDir: r.stateDir });
    assert.ok(v.ok);
    assert.equal(v.value.verify(approval, mac), true);
    assert.equal(v.value.verify({ ...approval }, mac), true, 'key order and identity do not matter');
    assert.equal(v.value.verify({ ...approval, approver: 'mallory' }, mac), false);
    assert.equal(v.value.verify({ ...approval, expiresAt: '2099' }, mac), false);
    for (const bad of [undefined, null, '', 'zz', mac.slice(1), `${mac}0`, 42, mac.toUpperCase()]) assert.equal(v.value.verify(approval, bad), false);
    const other = signerWithNewKey(path.join(r.dir, 'arcfactory', 'projects', 'proj-ffffffff'), 2);
    assert.equal(v.value.verify(approval, other.sign(approval)), false, 'another project key does not verify');
  } finally { r.done(); }
});

test('verifying never creates a key; with no key nothing verifies', () => {
  const r = root();
  try {
    const v = openApprovalVerifier({ stateDir: r.stateDir });
    assert.ok(v.ok);
    assert.equal(v.value.verify(approval, 'a'.repeat(64)), false);
    assert.equal(existsSync(path.join(r.dir, 'arcfactory', 'keys')), false);
  } finally { r.done(); }
});

test('a malformed key file is an error, never silently replaced', () => {
  const r = root();
  try {
    const file = approvalKeyFile({ stateDir: r.stateDir });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'not a key');
    for (const open of [openApprovalSigner, openApprovalVerifier]) {
      const res = open({ stateDir: r.stateDir });
      assert.equal(res.ok, false);
      if (!res.ok) assert.match(res.errors.join(' '), /malformed/);
    }
    assert.equal(readFileSync(file, 'utf8'), 'not a key');
  } finally { r.done(); }
});

test('a short randomBytes source is refused', () => {
  const r = root();
  try {
    assert.equal(createApprovalKey({ stateDir: r.stateDir, randomBytes: () => new Uint8Array(3) }).ok, false);
    assert.equal(existsSync(approvalKeyFile({ stateDir: r.stateDir })), false);
  } finally { r.done(); }
});

test('N11: MACs are versioned (v2:<hex>); a bare-hex MAC from the old format never verifies, even one computed over the same value with the old domain', async () => {
  const { createHmac } = await import('node:crypto');
  const r = root();
  try {
    const s = { value: signerWithNewKey(r.stateDir, 3) };
    const mac = s.value.sign(approval);
    assert.match(mac, /^v2:[0-9a-f]{64}$/);
    const old = createHmac('sha256', Buffer.alloc(32, 3)).update('arcfactory.approval.mac/1\n').update(JSON.stringify(Object.fromEntries(Object.entries(approval).sort()))).digest('hex');
    assert.equal(s.value.verify(approval, old), false);
    assert.equal(s.value.verify(approval, mac.slice(3)), false, 'the version tag is part of the format');
  } finally { r.done(); }
});
