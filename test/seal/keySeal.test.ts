import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { generateSigningKeyPair, probeKeyMode, readSealedKey, resolveKeyMode, scrub, SealError, writeSealedKey } from '../../src/seal/index.ts';
import type { CommandRunner, KeyMode } from '../../src/seal/index.ts';
import { tempDir } from './helpers.ts';

const bodyOf = (pem: string) => pem.split('\n')[1]!;
const never: CommandRunner = async (cmd) => { throw new Error(`no command may run here, got ${cmd}`); };

test('resolveKeyMode picks the platform default and honours an explicit mode', () => {
  const cases: Array<[NodeJS.Platform, Record<string, string>, string]> = [
    ['win32', {}, 'dpapi'],
    ['win32', { CI: 'true' }, 'dpapi'],
    ['darwin', {}, 'keychain'],
    ['darwin', { CI: 'true' }, 'acl'],
    ['darwin', { ARCFACTORY_KEY_MODE: 'acl' }, 'acl'],
    ['win32', { ARCFACTORY_KEY_MODE: 'acl' }, 'acl'],
    ['linux', { ARCFACTORY_KEY_MODE: 'acl' }, 'acl'],
    ['win32', { ARCFACTORY_KEY_MODE: 'dpapi' }, 'dpapi'],
    ['darwin', { ARCFACTORY_KEY_MODE: 'keychain' }, 'keychain'],
  ];
  for (const [platform, env, expected] of cases) assert.equal(resolveKeyMode(platform, env), expected, `${platform} ${JSON.stringify(env)}`);
});

test('resolveKeyMode fails closed for an unsupported or unavailable mode and for a platform with no default', () => {
  const cases: Array<[NodeJS.Platform, Record<string, string>]> = [
    ['win32', { ARCFACTORY_KEY_MODE: 'none' }],
    ['win32', { ARCFACTORY_KEY_MODE: 'keychain' }],
    ['darwin', { ARCFACTORY_KEY_MODE: 'dpapi' }],
    ['linux', { ARCFACTORY_KEY_MODE: 'dpapi' }],
    ['linux', { ARCFACTORY_KEY_MODE: 'keychain' }],
    ['linux', { ARCFACTORY_KEY_MODE: 'plaintext' }],
    ['linux', {}],
    ['freebsd', {}],
  ];
  for (const [platform, env] of cases) assert.throws(() => resolveKeyMode(platform, env), (e) => e instanceof SealError && /key mode/i.test(e.message), `${platform} ${JSON.stringify(env)}`);
});

test('an unsupported seal mode fails closed on write and on read, and writes nothing', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'k.sealed');
  const pem = generateSigningKeyPair().privateKeyPem;
  for (const mode of ['none', 'plaintext', '', 'ACL', undefined, 7] as unknown as KeyMode[]) {
    await assert.rejects(writeSealedKey(file, pem, { mode, account: 'a', platform: 'linux', runner: never }), (e) => e instanceof SealError && /not supported/.test(e.message), String(mode));
    await assert.rejects(readSealedKey(file, { mode, account: 'a', platform: 'linux', runner: never }), SealError, String(mode));
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('a mode the platform cannot provide fails closed without running any command and without leaving a file', async (t) => {
  const dir = tempDir(t);
  const pem = generateSigningKeyPair().privateKeyPem;
  await assert.rejects(writeSealedKey(join(dir, 'a'), pem, { mode: 'dpapi', account: 'a', platform: 'linux', runner: never }), /requires Windows/);
  await assert.rejects(writeSealedKey(join(dir, 'b'), pem, { mode: 'keychain', account: 'a', platform: 'linux', runner: never }), /requires macOS/);
  await assert.rejects(writeSealedKey(join(dir, 'c'), pem, { mode: 'keychain', account: 'a', platform: 'win32', runner: never }), /requires macOS/);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(await probeKeyMode('dpapi', 'linux', never), { ok: false, detail: 'DPAPI requires Windows' });
  assert.deepEqual(await probeKeyMode('keychain', 'linux', never), { ok: false, detail: 'Keychain requires macOS' });
  assert.equal((await probeKeyMode('acl', 'linux', never)).ok, true);
  assert.equal((await probeKeyMode('bogus' as KeyMode, 'linux', never)).ok, false);
});

test('an account id that is not lowercase letters, digits and hyphens is refused (it reaches a command line)', async (t) => {
  const dir = tempDir(t);
  const pem = generateSigningKeyPair().privateKeyPem;
  for (const account of ['', 'A', 'a b', 'a;b', '-a', 'a\nb', '../x', 'a'.repeat(90)]) {
    await assert.rejects(writeSealedKey(join(dir, 'k'), pem, { mode: 'acl', account, platform: 'linux', runner: never }), /invalid key account id/, JSON.stringify(account));
  }
});

test('acl sealing round-trips the private key through an owner-only file (real files; permission strength differs by OS and filesystem)', async (t) => {
  const pem = generateSigningKeyPair().privateKeyPem;
  const file = join(tempDir(t), 'ed25519.sealed');
  const opts = { mode: 'acl' as const, account: 'repo-abc' };
  await writeSealedKey(file, pem, opts);
  assert.equal(await readSealedKey(file, opts), pem);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).mode, 'acl');
  if (process.platform === 'win32') {
    const acl = execFileSync('icacls', [file], { encoding: 'utf8' });
    assert.ok(acl.includes(userInfo().username));
    assert.doesNotMatch(acl, /Everyone|BUILTIN\\Users|Authenticated Users|\(I\)/);
  } else {
    // POSIX only: 0600 keeps other accounts out; it does not stop root or code running as the same user.
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test('re-sealing over an existing file replaces it atomically and leaves no temp file', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'ed25519.sealed');
  const opts = { mode: 'acl' as const, account: 'a' };
  const a = generateSigningKeyPair().privateKeyPem;
  const b = generateSigningKeyPair().privateKeyPem;
  await writeSealedKey(file, a, opts);
  await writeSealedKey(file, b, opts);
  assert.equal(await readSealedKey(file, opts), b);
  assert.deepEqual(readdirSync(dir), ['ed25519.sealed']);
});

/** A fake `security` CLI: `-i` stores the wrapping secret read from stdin, `find-generic-password` returns it. */
function fakeSecurity() {
  const items = new Map<string, string>();
  const calls: { cmd: string; args: string[]; input: string | undefined }[] = [];
  const runner: CommandRunner = async (cmd, args, o) => {
    calls.push({ cmd, args, input: o?.input });
    if (cmd !== 'security') return { code: 127, stdout: '', stderr: 'not found' };
    if (args[0] === '-i') {
      const m = /add-generic-password -U -s (\S+) -a (\S+) -w ([0-9a-f]+)/.exec(o?.input ?? '');
      if (!m) return { code: 1, stdout: '', stderr: 'bad input' };
      items.set(`${m[1]}/${m[2]}`, m[3]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'find-generic-password') {
      const v = items.get(`${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`);
      return v ? { code: 0, stdout: `${v}\n`, stderr: '' } : { code: 44, stdout: '', stderr: 'not found' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { runner, calls, items };
}

test('keychain mode (fake security CLI only): the wrapping secret goes on stdin, never argv, and never into the file', async (t) => {
  const fake = fakeSecurity();
  const pem = generateSigningKeyPair().privateKeyPem;
  const file = join(tempDir(t), 'ed25519.sealed');
  const opts = { mode: 'keychain' as const, account: 'repo-abc', platform: 'darwin' as const, runner: fake.runner };
  await writeSealedKey(file, pem, opts);
  const wrapKey = fake.items.get('arcFactory/repo-abc')!;
  assert.match(wrapKey, /^[0-9a-f]{64}$/);
  for (const c of fake.calls) assert.ok(!c.args.join(' ').includes(wrapKey));
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes('PRIVATE KEY') && !raw.includes(bodyOf(pem)) && !raw.includes(Buffer.from(pem).toString('base64').slice(0, 40)) && !raw.includes(wrapKey));
  assert.equal(await readSealedKey(file, opts), pem);
});

test('keychain mode fails closed when the item is missing, when the security CLI fails, and when the file is tampered', async (t) => {
  const fake = fakeSecurity();
  const pem = generateSigningKeyPair().privateKeyPem;
  const file = join(tempDir(t), 'ed25519.sealed');
  const opts = { mode: 'keychain' as const, account: 'repo-abc', platform: 'darwin' as const, runner: fake.runner };
  await writeSealedKey(file, pem, opts);
  const env = JSON.parse(readFileSync(file, 'utf8'));
  const ct = Buffer.from(env.ciphertext, 'base64');
  ct[0] = (ct[0]! ^ 1) & 0xff;
  writeFileSync(file, JSON.stringify({ ...env, ciphertext: ct.toString('base64') }));
  await assert.rejects(readSealedKey(file, opts), /unseal/i, 'GCM tag catches a tampered ciphertext');
  await writeSealedKey(file, pem, opts);
  fake.items.clear();
  await assert.rejects(readSealedKey(file, opts), /unseal/i, 'item missing');
  const broken: CommandRunner = async () => ({ code: 1, stdout: '', stderr: 'keychain locked' });
  await assert.rejects(writeSealedKey(join(tempDir(t), 'x'), pem, { ...opts, runner: broken }), /could not seal/);
  await assert.rejects(readSealedKey(file, { ...opts, account: 'other' }), /unseal|mismatch/i, 'another account');
});

/** A fake powershell: decodes the script to see whether it protects or unprotects, "encrypts" by prefixing, and records what it was given. */
function fakePowerShell() {
  const calls: { cmd: string; args: string[]; input: string }[] = [];
  const runner: CommandRunner = async (cmd, args, o) => {
    calls.push({ cmd, args, input: o?.input ?? '' });
    const script = Buffer.from(args[args.length - 1] ?? '', 'base64').toString('utf16le');
    const data = Buffer.from((o?.input ?? '').split('\n')[1] ?? '', 'base64');
    if (/\]::Protect\(\$data/.test(script)) return { code: 0, stdout: Buffer.concat([Buffer.from('DPAPI:'), data]).toString('base64'), stderr: '' };
    if (/\]::Unprotect\(\$data/.test(script)) {
      return data.subarray(0, 6).toString() === 'DPAPI:' ? { code: 0, stdout: data.subarray(6).toString('base64'), stderr: '' } : { code: 1, stdout: '', stderr: 'The data is invalid.' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected script' };
  };
  return { runner, calls };
}

test('dpapi mode (fake PowerShell only): stores ciphertext, the key goes on stdin and never argv, a wrong ciphertext fails closed', async (t) => {
  const fake = fakePowerShell();
  const pem = generateSigningKeyPair().privateKeyPem;
  const dir = tempDir(t);
  const file = join(dir, 'ed25519.sealed');
  // The fake runner stands in for whoami, powershell and icacls on a faked win32; the DACL step is exercised by the tests below.
  const dacl = daclRunner(fake.runner);
  const opts = { mode: 'dpapi' as const, account: 'repo-abc', platform: 'win32' as const, runner: dacl.runner };
  await writeSealedKey(file, pem, opts);
  const raw = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(raw).mode, 'dpapi');
  assert.ok(!raw.includes('PRIVATE KEY') && !raw.includes(bodyOf(pem)));
  for (const c of fake.calls) assert.ok(!c.args.join(' ').includes(bodyOf(pem)) && !Buffer.from(c.args.join(' '), 'base64').toString().includes(bodyOf(pem)));
  assert.ok(fake.calls[0]!.input.startsWith('repo-abc\n'), 'the account is bound in as entropy');
  assert.equal(await readSealedKey(file, opts), pem);
  const env = JSON.parse(raw);
  const ct = Buffer.from(env.ciphertext, 'base64');
  ct[0] = 0x58;
  writeFileSync(file, JSON.stringify({ ...env, ciphertext: ct.toString('base64') }));
  await assert.rejects(readSealedKey(file, opts), /could not unseal private key with DPAPI/);
});

test('dpapi probe through an injected runner', async () => {
  const good: CommandRunner = async () => ({ code: 0, stdout: 'AF-DPAPI-OK', stderr: '' });
  const bad: CommandRunner = async () => ({ code: 1, stdout: '', stderr: 'no DPAPI here' });
  assert.equal((await probeKeyMode('dpapi', 'win32', good)).ok, true);
  assert.deepEqual(await probeKeyMode('dpapi', 'win32', bad), { ok: false, detail: 'DPAPI round-trip failed: no DPAPI here' });
});

const OWNER = 'S-1-5-21-1-2-3-1001';

/** Wraps a runner with fake Windows tools: whoami, the DACL PowerShell step (exit `lockCode`), and `icacls /save` reporting `savedSddl`. */
function daclRunner(inner: CommandRunner | null, lockCode = 0, savedSddl = `D:PAI(A;;FA;;;${OWNER})`, owner = OWNER, expected = `D:P(A;;FA;;;${owner})`) {
  const calls: string[] = [];
  const runner: CommandRunner = async (cmd, args, o) => {
    calls.push(cmd);
    const name = cmd.split(/[\\/]/).pop()!.toLowerCase();
    if (name === 'whoami.exe') return { code: 0, stdout: `"host\\u","${owner}"\n`, stderr: '' };
    if (name === 'powershell.exe') {
      const script = Buffer.from(args[args.length - 1] ?? '', 'base64').toString('utf16le');
      if (script.includes('SetAccessRuleProtection')) return lockCode ? { code: lockCode, stdout: '', stderr: 'Access is denied.' } : { code: 0, stdout: expected, stderr: '' };
      if (inner) return inner(cmd, args, o);
    }
    if (name === 'icacls.exe' && args[1] === '/save') {
      writeFileSync(args[2]!, Buffer.from(`x\r\n${savedSddl}\r\n`, 'utf16le'));
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${cmd} ${args.join(' ')}` };
  };
  return { runner, calls };
}

test('windows owner-only lockdown (fake tools) fails closed and leaves nothing when the read-back DACL is not exactly the owner', async (t) => {
  const cases: Array<[string, string]> = [
    ['an extra SYSTEM ACE', `D:PAI(A;;FA;;;${OWNER})(A;;FA;;;SY)`],
    ['a logon-session read ACE', `D:PAI(A;;FA;;;${OWNER})(A;;0x1200a9;;;S-1-5-5-0-1)`],
    ['an unprotected DACL', `D:AI(A;;FA;;;${OWNER})`],
    ['a non-owner single ACE', 'D:PAI(A;;FA;;;S-1-5-21-9-9-9-500)'],
    ['less than full control', `D:PAI(A;;FR;;;${OWNER})`],
  ];
  for (const [name, sddl] of cases) {
    const dir = tempDir(t);
    const { runner } = daclRunner(null, 0, sddl);
    await assert.rejects(writeSealedKey(join(dir, 'k.sealed'), generateSigningKeyPair().privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner }), /owner-only/i, name);
    assert.deepEqual(readdirSync(dir), [], name);
  }
});

test('windows owner-only lockdown accepts the SDDL alias of the built-in Administrator owner, and refuses a non-owner alias', async (t) => {
  const admin = 'S-1-5-21-1-2-3-500';
  const dir = tempDir(t);
  const pem = generateSigningKeyPair().privateKeyPem;
  const ok = daclRunner(null, 0, 'D:PAI(A;;FA;;;LA)', admin, 'D:P(A;;FA;;;LA)').runner;
  await writeSealedKey(join(dir, 'k.sealed'), pem, { mode: 'acl', account: 'a', platform: 'win32', runner: ok });
  assert.equal(await readSealedKey(join(dir, 'k.sealed'), { mode: 'acl', account: 'a', platform: 'win32', runner: ok }), pem);
  for (const [saved, expected] of [['D:PAI(A;;FA;;;LA)', `D:P(A;;FA;;;${OWNER})`], ['D:PAI(A;;FA;;;BA)', `D:P(A;;FA;;;${OWNER})`], [`D:PAI(A;;FA;;;${OWNER})`, '']] as const) {
    const d = tempDir(t);
    await assert.rejects(writeSealedKey(join(d, 'k'), pem, { mode: 'acl', account: 'a', platform: 'win32', runner: daclRunner(null, 0, saved, OWNER, expected).runner }), /owner-only/i, saved);
    assert.deepEqual(readdirSync(d), []);
  }
});

test('a failed lockdown leaves no key file and no temp file, and keeps an existing key file untouched', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'ed25519.sealed');
  const { runner } = daclRunner(null, 5);
  const opts = { mode: 'acl' as const, account: 'a', platform: 'win32' as const, runner };
  await assert.rejects(writeSealedKey(file, generateSigningKeyPair().privateKeyPem, opts), /ACL/);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(file, 'previous');
  await assert.rejects(writeSealedKey(file, generateSigningKeyPair().privateKeyPem, opts), /ACL/);
  assert.deepEqual(readdirSync(dir), ['ed25519.sealed']);
  assert.equal(readFileSync(file, 'utf8'), 'previous');
});

test('windows tools are called by their System32 path when present, and never through a shell', async (t) => {
  const { runner, calls } = daclRunner(null);
  await writeSealedKey(join(tempDir(t), 'k'), generateSigningKeyPair().privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner });
  assert.ok(calls.length >= 3);
  // On Linux the System32 copies do not exist, so the bare file name is used; on Windows it is the absolute path.
  for (const c of calls) assert.match(c.toLowerCase(), process.platform === 'win32' ? /\\system32\\(whoami|icacls|windowspowershell\\v1\.0\\powershell)\.exe$/ : /^(whoami|icacls|powershell)\.exe$/);
});

test('an envelope whose mode differs from the configured mode is refused (no downgrade)', async (t) => {
  const file = join(tempDir(t), 'k');
  await writeSealedKey(file, generateSigningKeyPair().privateKeyPem, { mode: 'acl', account: 'a' });
  await assert.rejects(readSealedKey(file, { mode: 'dpapi', account: 'a', platform: 'win32', runner: never }), /does not match configured key mode/);
  await assert.rejects(readSealedKey(file, { mode: 'keychain', account: 'a', platform: 'darwin', runner: never }), /does not match configured key mode/);
});

test('a corrupted, unversioned or incomplete envelope fails closed', async (t) => {
  const dir = tempDir(t);
  const opts = { mode: 'acl' as const, account: 'a' };
  const cases: Array<[string, RegExp]> = [
    ['{"v":1,"mode":"acl"', /unreadable or corrupted/],
    ['[]', /unreadable or corrupted/],
    ['"x"', /unreadable or corrupted/],
    ['{"v":2,"mode":"acl","pem":"eA=="}', /unknown version/],
    ['{"v":1,"mode":"acl"}', /missing a required field/],
    ['{"v":1,"mode":"acl","pem":""}', /missing a required field/],
  ];
  for (const [text, re] of cases) {
    const file = join(dir, 'k');
    writeFileSync(file, text);
    await assert.rejects(readSealedKey(file, opts), re, text);
  }
  await assert.rejects(readSealedKey(join(dir, 'absent'), opts), /unreadable or corrupted/);
});

test('the sealed key is never printed: not in any error, not in any argument or stdin of a failing tool, not in a probe detail', async (t) => {
  const pem = generateSigningKeyPair().privateKeyPem;
  const body = bodyOf(pem);
  const b64 = Buffer.from(pem).toString('base64');
  const leaks: string[] = [];
  // A hostile tool that echoes everything it was given, on stderr and stdout, and fails.
  const echo: CommandRunner = async (cmd, args, o) => {
    const everything = `${cmd}\n${args.join('\n')}\n${o?.input ?? ''}`;
    leaks.push(`${cmd}\n${args.join('\n')}`);
    return { code: 1, stdout: everything, stderr: `${pem}\n${b64}\n${everything}` };
  };
  const messages: string[] = [];
  const attempt = async (p: Promise<unknown>) => { try { await p; messages.push('NO ERROR'); } catch (e) { messages.push(String((e as Error).message)); } };
  const dir = tempDir(t);
  await attempt(writeSealedKey(join(dir, 'a'), pem, { mode: 'dpapi', account: 'a', platform: 'win32', runner: echo }));
  await attempt(writeSealedKey(join(dir, 'b'), pem, { mode: 'keychain', account: 'a', platform: 'darwin', runner: echo }));
  await attempt(writeSealedKey(join(dir, 'c'), pem, { mode: 'acl', account: 'a', platform: 'win32', runner: echo }));
  await attempt(writeSealedKey(join(dir, 'd'), pem, { mode: 'nope' as KeyMode, account: 'a' }));
  await attempt(readSealedKey(join(dir, 'a'), { mode: 'acl', account: 'a' }));
  const probe = await probeKeyMode('dpapi', 'win32', echo);
  messages.push(probe.detail, (await probeKeyMode('keychain', 'darwin', echo)).detail);
  assert.ok(messages.length >= 7);
  for (const m of messages) {
    assert.ok(!m.includes(body) && !m.includes(b64.slice(0, 60)) && !m.includes('PRIVATE KEY'), m.slice(0, 120));
    assert.ok(m.length < 400, 'one short line');
  }
  // The key is handed to dpapi (as base64 on stdin) only to be protected, and never on a command line.
  assert.ok(leaks.length >= 3);
  for (const argv of leaks) assert.ok(!argv.includes(body) && !argv.includes(b64.slice(0, 60)), 'not in argv');
});

test('scrub keeps a short message, drops PEM armour and long base64 or hex runs, and cuts to one line', () => {
  assert.equal(scrub('Access is denied.\nsecond line'), 'Access is denied.');
  assert.equal(scrub('-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA\n-----END PRIVATE KEY-----'), 'MC4CAQAwBQYDK2VwBCIEIA');
  assert.equal(scrub(`failed with ${'a1b2'.repeat(20)} here`), 'failed with [redacted] here');
  assert.equal(scrub(''), '');
  assert.ok(scrub('x '.repeat(500)).length <= 200);
});
