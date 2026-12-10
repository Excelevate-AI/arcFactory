// Adapted from VeriFact (MIT, same author). See NOTICE.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SealError, scrub } from './errors.ts';
import { defaultCommandRunner, windowsSystemBinary } from './runner.ts';
import type { CommandRunner } from './runner.ts';

/**
 * How the Ed25519 private key is kept at rest:
 *  - `dpapi`: Windows DPAPI, current-user scope, through PowerShell. The file holds only DPAPI ciphertext.
 *  - `keychain`: a random AES-256-GCM wrapping secret held in the macOS Keychain; the file holds only the AES ciphertext.
 *  - `acl`: no encryption. The file holds the key (base64) and is made readable by its owner only: mode 0600 on POSIX, a protected
 *    single-owner DACL, read back and verified, on Windows. This is a file-permission control and its strength differs by OS and
 *    filesystem (a FAT volume or a root user on POSIX defeats it); it keeps other accounts out, not other code running as the owner.
 *
 * Fail closed: an unknown mode, a mode the platform cannot provide, a missing tool, a corrupt envelope or a mode mismatch is an error
 * (`SealError`) and never a fallback to a weaker mode. No message names or echoes key material.
 */
export type KeyMode = 'dpapi' | 'keychain' | 'acl';
const MODES: readonly string[] = ['dpapi', 'keychain', 'acl'];

export interface SealOptions {
  mode: KeyMode;
  /** Project id; binds the sealed blob to one project and names the Keychain item. Lowercase letters, digits and hyphens. */
  account: string;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
}

type Env = Record<string, string | undefined>;
type Resolved = { mode: KeyMode; account: string; platform: NodeJS.Platform; runner: CommandRunner };

/** The environment variable that picks the mode explicitly. */
export const KEY_MODE_ENV = 'ARCFACTORY_KEY_MODE';
const KEYCHAIN_SERVICE = 'arcFactory';
const ACCOUNT_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

function resolved(opts: SealOptions): Resolved {
  if (typeof opts.mode !== 'string' || !MODES.includes(opts.mode)) throw new SealError(`key mode ${JSON.stringify(String(opts.mode).slice(0, 40))} is not supported`);
  if (!ACCOUNT_RE.test(opts.account)) throw new SealError('invalid key account id');
  return { mode: opts.mode, account: opts.account, platform: opts.platform ?? process.platform, runner: opts.runner ?? defaultCommandRunner };
}

/**
 * An explicit `ARCFACTORY_KEY_MODE` wins. Otherwise DPAPI on Windows, Keychain on macOS (an owner-only file on macOS CI, where there is no
 * interactive Keychain). Anything else, Linux included, fails closed and asks for `acl` explicitly.
 */
export function resolveKeyMode(platform: NodeJS.Platform, env: Env): KeyMode {
  const explicit = env[KEY_MODE_ENV]?.trim();
  if (explicit) {
    if (explicit === 'acl') return 'acl';
    if (explicit === 'dpapi' && platform === 'win32') return 'dpapi';
    if (explicit === 'keychain' && platform === 'darwin') return 'keychain';
    throw new SealError(`key mode ${JSON.stringify(explicit.slice(0, 40))} is not supported on ${platform} (use dpapi on Windows, keychain on macOS, or acl)`);
  }
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return isCi(env) ? 'acl' : 'keychain';
  throw new SealError(`no default key mode on platform ${platform}; set ${KEY_MODE_ENV}=acl explicitly`);
}

function isCi(env: Env): boolean {
  const v = env.CI?.trim().toLowerCase();
  return v !== undefined && v !== '' && v !== '0' && v !== 'false';
}

/** Seals `privateKeyPem` into `file` (written to a fresh temp file, locked down, then renamed into place). */
export async function writeSealedKey(file: string, privateKeyPem: string, options: SealOptions): Promise<void> {
  const opts = resolved(options);
  let envelope: Record<string, unknown>;
  switch (opts.mode) {
    case 'dpapi':
      envelope = { v: 1, mode: 'dpapi', ciphertext: await dpapi('protect', opts, Buffer.from(privateKeyPem, 'utf8')) };
      break;
    case 'keychain':
      envelope = { v: 1, mode: 'keychain', service: KEYCHAIN_SERVICE, ...(await keychainSeal(privateKeyPem, opts)) };
      break;
    case 'acl':
      envelope = { v: 1, mode: 'acl', pem: Buffer.from(privateKeyPem, 'utf8').toString('base64') };
      break;
  }
  // A fresh temp file, locked down before it is renamed into place: a failed lockdown never leaves a readable key or clobbers an existing one.
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' });
    await restrictToOwner(tmp, opts);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    if (e instanceof SealError) throw e;
    throw new SealError(`could not write the sealed key: ${scrub((e as Error).message)}`);
  }
}

export async function readSealedKey(file: string, options: SealOptions): Promise<string> {
  const opts = resolved(options);
  let env: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    env = parsed as Record<string, unknown>;
  } catch (e) {
    throw new SealError(`sealed key file is unreadable or corrupted: ${scrub((e as Error).message)}`);
  }
  if (env.v !== 1) throw new SealError('sealed key file has an unknown version');
  if (env.mode !== opts.mode) throw new SealError(`sealed key mode ${JSON.stringify(String(env.mode).slice(0, 40))} does not match configured key mode "${opts.mode}"`);
  try {
    switch (opts.mode) {
      case 'dpapi':
        return (await dpapi('unprotect', opts, Buffer.from(str(env.ciphertext), 'base64'))).toString('utf8');
      case 'keychain':
        return await keychainUnseal(env, opts);
      case 'acl':
        return Buffer.from(str(env.pem), 'base64').toString('utf8');
    }
  } catch (e) {
    if (e instanceof SealError) throw e;
    throw new SealError(`could not unseal private key: ${scrub((e as Error).message)}`);
  }
}

/** Non-destructive availability check for a mode (a doctor line). Never throws. */
export async function probeKeyMode(mode: KeyMode, platform: NodeJS.Platform = process.platform, runner: CommandRunner = defaultCommandRunner): Promise<{ ok: boolean; detail: string }> {
  if (!MODES.includes(mode)) return { ok: false, detail: 'unknown key mode' };
  if (mode === 'acl') return { ok: true, detail: 'owner-only file (permission strength differs by OS)' };
  if (mode === 'dpapi') {
    if (platform !== 'win32') return { ok: false, detail: 'DPAPI requires Windows' };
    const r = await runPowerShell(runner, DPAPI_PROBE_SCRIPT, '');
    return r.code === 0 && r.stdout.includes('AF-DPAPI-OK')
      ? { ok: true, detail: 'Windows DPAPI CurrentUser round-trip OK' }
      : { ok: false, detail: `DPAPI round-trip failed: ${scrub(r.stderr)}` };
  }
  if (platform !== 'darwin') return { ok: false, detail: 'Keychain requires macOS' };
  const r = await runner('security', ['list-keychains'], { timeoutMs: 15_000 });
  return r.code === 0 ? { ok: true, detail: 'macOS Keychain reachable' } : { ok: false, detail: `security CLI failed: ${scrub(r.stderr)}` };
}

// ---------- DPAPI (Windows) ----------

const DPAPI_SCRIPT = (op: 'Protect' | 'Unprotect') => `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $lines = [Console]::In.ReadToEnd() -split "\`n"
  $entropy = [Text.Encoding]::UTF8.GetBytes('arcfactory-seal-key-v1:' + $lines[0].Trim())
  $data = [Convert]::FromBase64String($lines[1].Trim())
  $out = [Security.Cryptography.ProtectedData]::${op}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Convert]::ToBase64String($out))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

const DPAPI_PROBE_SCRIPT = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $d = [byte[]](1..16); $s = [Security.Cryptography.DataProtectionScope]::CurrentUser
  $p = [Security.Cryptography.ProtectedData]::Protect($d, $null, $s)
  $u = [Security.Cryptography.ProtectedData]::Unprotect($p, $null, $s)
  if ([Convert]::ToBase64String($u) -eq [Convert]::ToBase64String($d)) { [Console]::Out.Write('AF-DPAPI-OK') } else { exit 1 }
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

async function dpapi(op: 'protect', opts: Resolved, data: Buffer): Promise<string>;
async function dpapi(op: 'unprotect', opts: Resolved, data: Buffer): Promise<Buffer>;
async function dpapi(op: 'protect' | 'unprotect', opts: Resolved, data: Buffer): Promise<string | Buffer> {
  if (opts.platform !== 'win32') throw new SealError('DPAPI sealing requires Windows');
  const script = DPAPI_SCRIPT(op === 'protect' ? 'Protect' : 'Unprotect');
  const r = await runPowerShell(opts.runner, script, `${opts.account}\n${data.toString('base64')}\n`);
  const out = r.stdout.trim();
  if (r.code !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(out)) {
    throw new SealError(`could not ${op === 'protect' ? 'seal' : 'unseal'} private key with DPAPI: ${scrub(r.stderr)}`);
  }
  return op === 'protect' ? out : Buffer.from(out, 'base64');
}

function runPowerShell(runner: CommandRunner, script: string, input: string) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return runner(
    windowsSystemBinary('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { input, timeoutMs: 60_000 },
  );
}

// ---------- Keychain (macOS) ----------

async function keychainSeal(privateKeyPem: string, opts: Resolved) {
  if (opts.platform !== 'darwin') throw new SealError('Keychain sealing requires macOS');
  const wrapKey = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wrapKey, iv);
  cipher.setAAD(Buffer.from(opts.account, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(privateKeyPem, 'utf8'), cipher.final()]);
  // `security -i` reads its commands from stdin, so the wrapping secret never appears in an argument list.
  const r = await opts.runner('security', ['-i'], {
    input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${opts.account} -w ${wrapKey.toString('hex')}\n`,
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new SealError(`could not seal private key in macOS Keychain: ${scrub(r.stderr)}`);
  return { account: opts.account, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

async function keychainUnseal(env: Record<string, unknown>, opts: Resolved): Promise<string> {
  if (opts.platform !== 'darwin') throw new SealError('Keychain unsealing requires macOS');
  if (env.account !== opts.account) throw new SealError('could not unseal private key: Keychain account mismatch');
  const r = await opts.runner('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', opts.account, '-w'], { timeoutMs: 30_000 });
  const hex = r.stdout.trim();
  if (r.code !== 0 || !/^[0-9a-f]{64}$/.test(hex)) throw new SealError(`could not unseal private key: Keychain item unavailable (${scrub(r.stderr)})`);
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hex, 'hex'), Buffer.from(str(env.iv), 'base64'));
  decipher.setAAD(Buffer.from(opts.account, 'utf8'));
  decipher.setAuthTag(Buffer.from(str(env.tag), 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(str(env.ciphertext), 'base64')), decipher.final()]).toString('utf8');
}

// ---------- owner-only file ----------

/**
 * Replaces the DACL with a protected descriptor holding exactly one ACE (owner SID, full control). `icacls /grant:r` alone keeps the
 * explicit creation ACEs (SYSTEM, Administrators, logon session).
 */
const OWNER_DACL_SCRIPT = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try {
  $lines = [Console]::In.ReadToEnd() -split "\`n"
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($lines[0].Trim()))
  $sid = New-Object System.Security.Principal.SecurityIdentifier($lines[1].Trim())
  $sec = New-Object System.Security.AccessControl.FileSecurity
  $sec.SetAccessRuleProtection($true, $false)
  $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  [System.IO.File]::SetAccessControl($path, $sec)
  # The expected owner-only DACL as Windows renders it (well-known accounts use aliases, e.g. LA for RID 500).
  $expected = New-Object System.Security.AccessControl.RawSecurityDescriptor("D:P(A;;FA;;;" + $sid.Value + ")")
  [Console]::Out.Write($expected.GetSddlForm([System.Security.AccessControl.AccessControlSections]::Access))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

/** Owner-only access: POSIX 0600, or a verified protected single-owner DACL on Windows. */
async function restrictToOwner(file: string, opts: Resolved): Promise<void> {
  if (opts.platform !== 'win32') {
    chmodSync(file, 0o600);
    return;
  }
  const who = await opts.runner(windowsSystemBinary('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 15_000 });
  const sid = /"(S-1-[0-9-]+)"/.exec(who.stdout)?.[1];
  if (who.code !== 0 || !sid) throw new SealError('could not resolve the current user SID to restrict key file access');
  const r = await runPowerShell(opts.runner, OWNER_DACL_SCRIPT, `${Buffer.from(file, 'utf8').toString('base64')}\n${sid}\n`);
  if (r.code !== 0) throw new SealError(`could not restrict key file ACL: ${scrub(r.stderr || r.stdout)}`);
  // The owner's ACE token exactly as .NET renders it for this SID: the SID itself or a well-known alias.
  const ownerToken = /^D:P\(A;;FA;;;(S-1-[0-9-]+|[A-Z]{2})\)$/.exec(r.stdout.trim())?.[1];
  const sddl = await readDacl(file, opts.runner);
  const m = /^D:([A-Z]*)\(A;;FA;;;(S-1-[0-9-]+|[A-Z]{2})\)$/.exec(sddl);
  if (!ownerToken || !m || !m[1]!.includes('P') || m[2] !== ownerToken) throw new SealError(`key file DACL is not owner-only after lockdown: ${sddl || '(unreadable)'}`);
}

/** An independent read-back of a file's DACL in SDDL form through `icacls /save` (UTF-16LE: a name line, then the SDDL line). */
async function readDacl(file: string, runner: CommandRunner): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'af-acl-'));
  try {
    const save = path.join(dir, 'acl.txt');
    const r = await runner(windowsSystemBinary('icacls.exe'), [file, '/save', save], { timeoutMs: 15_000 });
    if (r.code !== 0) return '';
    return readFileSync(save).toString('utf16le').split(/\r?\n/)[1]?.trim() ?? '';
  } catch {
    return '';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function str(v: unknown): string {
  if (typeof v !== 'string' || v === '') throw new SealError('sealed key file is missing a required field');
  return v;
}
