// The launcher the Docker runner profile puts in the project's `runner` slot (docs/ISOLATION.md).
//
// Why a launcher and not `docker` directly: arcFactory starts the configured runner with a fixed command line, with the REPOSITORY as the working
// directory, the whole Invocation as JSON on stdin and the result expected as one JSON document on stdout. The maker workspace is a new directory
// per attempt and is named only inside the brief file (in the private state dir), so no fixed `docker run` line can mount "only the workspace".
// This file reads the Invocation and the brief like the Claude Code adapter does, checks the brief digest, and starts ONE container whose command
// line is the (validated) template in this runner's own arguments, with exactly two things substituted: the workspace paths.
//
// It is deliberately self-contained (node: imports only): the runner digest of `arcfactory boundary-check` covers the bytes of this file, so a
// receipt is bound to exactly this logic. It is trusted host code: it is not isolated, the container it starts is.

import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the workspace appears inside the container. */
export const CONTAINER_WORKDIR = '/work';
export const MOUNT_WORKSPACE = `type=bind,src={workspace},dst=${CONTAINER_WORKDIR}`;
/** The worktree's `.git` POINTER FILE, read-only: the maker cannot rewrite it to aim host git at a git directory it wrote itself. */
export const MOUNT_GIT_FILE = `type=bind,src={workspaceGit},dst=${CONTAINER_WORKDIR}/.git,readonly`;
export const ENVELOPE_KIND = 'arcfactory.container-invocation';
/** The only environment variables a container may be given, each with an explicit value in the runner arguments: nothing is ever copied from the host. */
export const ENV_ALLOW = ['HOME', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL', 'ARCFACTORY_WORKSPACE'] as const;
export const ENV_ALLOW_EGRESS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'] as const;
/** The command prefix every container command must start with: a hard in-container deadline (the host cannot stop a container once this process is killed) and umask 0. */
export const WATCHDOG_SHELL = 'umask 0 && exec "$@"';
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const NETWORK_REFUSED = new Set(['host', 'bridge', 'default', 'none']);
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;

const BOOLEAN_OPTIONS = new Set(['--rm', '-i', '--read-only']);
const VALUE_OPTIONS = new Set([
  '--pull', '--network', '--cap-drop', '--security-opt', '--user', '--memory', '--pids-limit', '--cpus', '--tmpfs', '--mount', '-e', '--env', '-w', '--workdir', '--stop-timeout', '--label',
]);
const KNOWN_DANGEROUS: Readonly<Record<string, string>> = {
  '--privileged': 'gives the container the host\'s devices and all capabilities', '--cap-add': 'adds a Linux capability', '--device': 'exposes a host device',
  '-v': 'mounts a host path (only the workspace mounts are allowed)', '--volume': 'mounts a host path (only the workspace mounts are allowed)', '--volumes-from': 'shares another container\'s mounts',
  '--pid': 'shares the host process namespace', '--ipc': 'shares the host IPC namespace', '--uts': 'shares the host UTS namespace', '--userns': 'changes the user namespace',
  '--cgroupns': 'changes the cgroup namespace', '--env-file': 'copies variables from a file (every variable must be an explicit NAME=value)', '--sysctl': 'changes kernel parameters',
  '-p': 'publishes a port', '--publish': 'publishes a port', '-P': 'publishes every port', '--group-add': 'adds a group', '--entrypoint': 'replaces the image entrypoint',
  '--net': 'use --network', '--ulimit': 'not part of the profile', '--add-host': 'not part of the profile', '--name': 'the launcher names the container itself',
  '--restart': 'a maker container must not outlive its run', '-d': 'a detached container outlives its run', '--detach': 'a detached container outlives its run', '-t': 'a terminal is not a pipe', '--tty': 'a terminal is not a pipe',
  '--security-opt=seccomp=unconfined': 'switches the syscall filter off', '--init': 'not part of the profile',
};

/** What the validator read out of a template. */
export interface TemplateReading {
  problems: string[];
  /** `none`, or the named network of the unmeasured egress variant. Null when it could not be read. */
  network: string | null;
  uid: number | null;
  image: string | null;
  /** Everything after the watchdog prefix: the command that runs in the container. */
  command: string[];
  env: Record<string, string>;
}

const isPositiveInt = (s: string): boolean => /^[1-9]\d{0,8}$/.test(s);

/**
 * Decides whether `args` (everything after `docker`, with the `{workspace}` placeholders unsubstituted) is the hardened profile. It is a strict ALLOW-list
 * parse: an option it does not know is refused (a few known-dangerous ones with the reason), every required control must be present, and the only mounts
 * are the two workspace mounts. `hostUid` (POSIX) refuses a container user that is the same user as the owner.
 */
export function readDockerTemplate(args: readonly string[], opts: { hostUid?: number | null } = {}): TemplateReading {
  const problems: string[] = [];
  const reading: TemplateReading = { problems, network: null, uid: null, image: null, command: [], env: {} };
  const seen: Record<string, string[]> = {};
  const flags = new Set<string>();
  if (args[0] !== 'run') problems.push('the first argument must be "run"');
  let i = 1;
  for (; i < args.length; i++) {
    const t = args[i]!;
    if (!t.startsWith('-')) break;
    const eq = t.startsWith('--') ? t.indexOf('=') : -1;
    const name = eq > 0 ? t.slice(0, eq) : t;
    const inline = eq > 0 ? t.slice(eq + 1) : undefined;
    if (BOOLEAN_OPTIONS.has(name) && inline === undefined) { flags.add(name); continue; }
    if (VALUE_OPTIONS.has(name)) {
      const value = inline ?? args[++i];
      if (value === undefined) { problems.push(`${name} needs a value`); break; }
      (seen[name] ??= []).push(value);
      continue;
    }
    const why = KNOWN_DANGEROUS[name] ?? KNOWN_DANGEROUS[t];
    problems.push(why !== undefined ? `docker option ${name} is refused: ${why}` : `docker option ${name} is not part of the profile`);
    if (inline === undefined && args[i + 1] !== undefined && !args[i + 1]!.startsWith('-') && name !== '--privileged') i++; // its value, not the image
  }
  const image = args[i];
  const rest = args.slice(i + 1);
  if (image === undefined) problems.push('no image');
  else if (!IMAGE.test(image)) problems.push(`the image "${image}" is not a plain image reference`);
  else reading.image = image;

  for (const required of ['--rm', '-i', '--read-only'] as const) if (!flags.has(required)) problems.push(`${required} is required`);
  const one = (name: string): string | undefined => {
    const v = seen[name] ?? [];
    if (v.length !== 1) { problems.push(v.length === 0 ? `${name} is required` : `${name} must be given once`); return undefined; }
    return v[0];
  };
  const pull = one('--pull');
  if (pull !== undefined && pull !== 'never') problems.push('--pull must be "never": the image is built locally and the container may not reach a registry');
  const network = one('--network');
  if (network !== undefined) {
    if (network === 'none') reading.network = 'none';
    else if (!NETWORK_NAME.test(network) || NETWORK_REFUSED.has(network) || network.startsWith('container')) problems.push(`--network ${network} is refused: only "none" or a named, owner-created network (the unmeasured egress variant) is allowed, never host, bridge or container:`);
    else reading.network = network;
  }
  const drops = seen['--cap-drop'] ?? [];
  if (drops.length !== 1 || drops[0] !== 'ALL') problems.push('--cap-drop ALL is required (exactly once)');
  const secopts = seen['--security-opt'] ?? [];
  if (secopts.length === 0 || secopts.some((s) => !/^no-new-privileges(?:[=:]true)?$/.test(s))) problems.push('--security-opt no-new-privileges is required, and no other security option is allowed (seccomp, apparmor, label and systempaths must stay at the Docker default)');
  const user = one('--user');
  if (user !== undefined) {
    const m = /^(\d{1,9}):(\d{1,9})$/.exec(user);
    if (!m) problems.push('--user must be numeric uid:gid');
    else {
      reading.uid = Number(m[1]);
      if (reading.uid < 1000 || Number(m[2]) < 1000) problems.push('--user must be a fixed non-root uid:gid of 1000 or more');
      if (opts.hostUid !== undefined && opts.hostUid !== null && reading.uid === opts.hostUid) problems.push(`--user ${user} is the owner's own uid on this machine: the container user must not be the user that owns the data root`);
    }
  }
  const memory = one('--memory');
  if (memory !== undefined && !/^[1-9]\d{0,8}[bkmg]$/i.test(memory)) problems.push('--memory must be a size such as 2g');
  const pids = one('--pids-limit');
  if (pids !== undefined && !isPositiveInt(pids)) problems.push('--pids-limit must be a positive whole number');
  const cpus = seen['--cpus'] ?? [];
  if (cpus.length > 1 || cpus.some((c) => !/^\d{1,3}(?:\.\d{1,2})?$/.test(c) || Number(c) <= 0)) problems.push('--cpus must be a positive number, given at most once');
  for (const t of seen['--tmpfs'] ?? []) if (!/^\/tmp(?::[a-z0-9=,]+)?$/.test(t)) problems.push(`--tmpfs ${t} is refused: only /tmp may be a tmpfs`);
  const stop = seen['--stop-timeout'] ?? [];
  if (stop.some((s) => !isPositiveInt(s))) problems.push('--stop-timeout must be a positive whole number');
  const mounts = [...(seen['--mount'] ?? [])].sort();
  const wanted = [MOUNT_WORKSPACE, MOUNT_GIT_FILE].sort();
  if (mounts.length !== wanted.length || mounts.some((m, k) => m !== wanted[k])) {
    problems.push(`the mounts must be exactly the two workspace mounts (${MOUNT_WORKSPACE} and ${MOUNT_GIT_FILE}); got ${mounts.length === 0 ? 'none' : mounts.join(' | ')}`);
  }
  const workdirs = [...(seen['-w'] ?? []), ...(seen['--workdir'] ?? [])];
  if (workdirs.length !== 1 || workdirs[0] !== CONTAINER_WORKDIR) problems.push(`the working directory must be ${CONTAINER_WORKDIR}`);
  const allowed = new Set<string>([...ENV_ALLOW, ...(reading.network !== null && reading.network !== 'none' ? ENV_ALLOW_EGRESS : [])]);
  for (const e of [...(seen['-e'] ?? []), ...(seen['--env'] ?? [])]) {
    const eq = e.indexOf('=');
    if (eq <= 0) { problems.push(`-e ${e} copies a variable from the host environment: give every variable an explicit NAME=value`); continue; }
    const key = e.slice(0, eq);
    const value = e.slice(eq + 1);
    if (!allowed.has(key)) problems.push(`-e ${key} is not on the environment allow-list (${[...allowed].join(', ')})`);
    else if (/[\r\n\0]/.test(value) || /\/\/[^/@\s]*@/.test(value)) problems.push(`-e ${key}: the value must be one line and carry no credentials`);
    else reading.env[key] = value;
  }
  for (const l of seen['--label'] ?? []) if (!/^[A-Za-z0-9._-]+=[^\s]{0,128}$/.test(l)) problems.push(`--label ${l} is not a plain key=value`);

  const wd = ['timeout', '-s', 'KILL'];
  if (rest.length < 9 || wd.some((w, k) => rest[k] !== w) || !isPositiveInt(rest[3] ?? '') || rest[4] !== 'sh' || rest[5] !== '-c' || rest[6] !== WATCHDOG_SHELL || rest[7] !== 'arcfactory') {
    problems.push(`the container command must start with: timeout -s KILL <seconds> sh -c '${WATCHDOG_SHELL}' arcfactory <command...> (a hard in-container deadline)`);
  } else reading.command = rest.slice(8);
  return reading;
}

/** What the launcher read from the Invocation and its brief. */
export interface Staged { invocation: Record<string, unknown>; briefText: string; role: string; workspaceDir: string | null; readOnly: boolean }

const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Reads the Invocation (stdin) and the brief it references, and checks the brief digest as the adapter does. Throws a plain sentence. */
export function stageInvocation(stdinText: string, cwd: string): Staged {
  let inv: unknown;
  try { inv = JSON.parse(stdinText); } catch { throw new Error('stdin is not the Invocation JSON arcFactory sends'); }
  if (typeof inv !== 'object' || inv === null || Array.isArray(inv)) throw new Error('stdin is not an Invocation object');
  const o = inv as Record<string, unknown>;
  const ref = o['briefRef'];
  const path = typeof ref === 'object' && ref !== null ? (ref as Record<string, unknown>)['path'] : undefined;
  const digest = typeof ref === 'object' && ref !== null ? (ref as Record<string, unknown>)['digest'] : undefined;
  if (typeof path !== 'string' || typeof digest !== 'string' || !isAbsolute(path)) throw new Error('the Invocation has no absolute briefRef.path and briefRef.digest');
  const role = typeof o['role'] === 'string' ? o['role'] : '';
  const briefText = readFileSync(path, 'utf8');
  if (sha256Hex(briefText) !== digest) throw new Error('the brief file does not match its digest: it was changed after the invocation was made');
  let brief: unknown;
  try { brief = JSON.parse(briefText); } catch { brief = {}; }
  const b = typeof brief === 'object' && brief !== null && !Array.isArray(brief) ? brief as Record<string, unknown> : {};
  const dir = b['workspaceDir'];
  if (dir !== undefined && (typeof dir !== 'string' || !isAbsolute(dir))) throw new Error('the brief names a workspaceDir that is not an absolute path');
  const briefPath = resolve(path);
  if (typeof dir === 'string') {
    let real: string;
    try { real = realpathSync(dir); if (!statSync(real).isDirectory()) throw new Error('not a directory'); } catch { throw new Error(`the workspace ${dir} is not an existing directory`); }
    if (/[,"\r\n\0]/.test(real)) throw new Error('the workspace path contains a comma, quote or line break, which a docker --mount value cannot carry safely');
    const repo = resolve(cwd);
    if (inside(real, briefPath) || inside(real, repo)) throw new Error('the workspace holds the brief or the repository: a container never gets the private state or the base repository');
    if (inside(repo, real) || inside(real, resolve(homedir())) || real === resolve(sep)) throw new Error('the workspace is the repository (or inside it), the home directory (or above it) or the file system root; refused');
    return { invocation: o, briefText, role, workspaceDir: real, readOnly: b['readOnly'] === true || role === 'checker' };
  }
  return { invocation: o, briefText, role, workspaceDir: null, readOnly: true };
}

/** True when `inner` is `outer` or below it (lexically; both already absolute). */
function inside(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Makes the workspace usable by the container's fixed uid (which does not own it): group and other get read/write (read-only mounts: read). Never follows a link. POSIX only. */
export function prepareWorkspace(dir: string, readOnly: boolean): string[] {
  const warnings: string[] = [];
  const addDir = readOnly ? 0o055 : 0o077;
  const addFile = readOnly ? 0o044 : 0o066;
  const walk = (d: string): void => {
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const p = join(d, name);
      if (d === dir && name === '.git') continue;
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      const add = st.isDirectory() ? addDir : st.isFile() ? addFile : 0;
      if (add !== 0 && (st.mode & add) !== add) {
        try { chmodSync(p, st.mode | add); } catch (e) { if (warnings.length < 3) warnings.push(`could not change the mode of ${p}: ${(e as Error).message}`); }
      }
      if (st.isDirectory()) walk(p);
    }
  };
  try { const st = lstatSync(dir); if ((st.mode & addDir) !== addDir) chmodSync(dir, st.mode | addDir); } catch (e) { warnings.push(`could not change the mode of ${dir}: ${(e as Error).message}`); }
  walk(dir);
  return warnings;
}

export interface RunInput {
  template: readonly string[];
  stdinText: string;
  cwd: string;
  /** The docker executable. */
  docker?: string;
  platform?: string;
  hostUid?: number | null;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Test seam: how the docker client is started. Default `child_process.spawn`. */
  spawnProcess?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe']; windowsHide: true; shell: false }) => ChildProcessWithoutNullStreams;
}
export interface RunOutput { code: number; stdout: string; stderr: string }

const MAX_OUT = 16 * 1024 * 1024;
const BYTE_EXACT = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.eol=lf'];

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile('git', [...BYTE_EXACT, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
      done({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? err?.message ?? '') });
    });
  });
}

/**
 * Runs the container for one invocation. Returns the container's stdout (the BridgeResult JSON) and exit code. For a maker whose result is `ok`, the
 * work the container did is committed HERE, on the host, because the container cannot see the worktree's git directory (that is the point): the
 * launcher stages and commits exactly what the controller's own capture would, and reports that commit as `candidateHead`.
 */
export async function runContainer(input: RunInput): Promise<RunOutput> {
  const platform = input.platform ?? process.platform;
  const template = [...input.template];
  const reading = readDockerTemplate(template, { hostUid: input.hostUid ?? null });
  if (reading.problems.length > 0) return { code: 1, stdout: '', stderr: `the container profile in this runner's arguments is refused:\n${reading.problems.map((p) => `  - ${p}`).join('\n')}\n` };

  let staged: Staged;
  try { staged = stageInvocation(input.stdinText, input.cwd); } catch (e) { return { code: 1, stdout: '', stderr: `${(e as Error).message}\n` }; }
  const env = input.env ?? process.env;
  const ws = staged.workspaceDir;
  if (staged.role !== 'maker' && staged.role !== 'checker' && staged.role !== 'planner' && staged.role !== 'explorer') return { code: 1, stdout: '', stderr: `the role "${staged.role}" is not one this profile runs\n` };
  if (staged.role === 'maker' && ws === null) return { code: 1, stdout: '', stderr: 'a maker invocation without a workspaceDir in its brief; refused\n' };

  let gitFileBefore: string | null = null;
  const hasGitFile = ws !== null && (() => { try { return lstatSync(join(ws, '.git')).isFile(); } catch { return false; } })();
  if (ws !== null && hasGitFile) gitFileBefore = readFileSync(join(ws, '.git'), 'utf8');
  if (staged.role === 'maker' && !hasGitFile) return { code: 1, stdout: '', stderr: `the maker workspace ${ws} has no .git pointer file: it is not a linked worktree made by arcFactory; refused\n` };

  const warnings = ws !== null && platform !== 'win32' ? prepareWorkspace(ws, staged.readOnly) : [];

  // The command line: the template with the workspace mounts substituted (read-only for a checker, absent for a role with no workspace), and the container named.
  const argv: string[] = [];
  const name = `arcfactory-${String(staged.invocation['invocationId'] ?? 'run').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 40)}-${randomBytes(4).toString('hex')}`;
  for (let i = 0; i < template.length; i++) {
    const t = template[i]!;
    if (t === '--mount') {
      const v = template[++i]!;
      if (ws === null) continue; // no workspace: no mount
      if (v === MOUNT_GIT_FILE) { if (hasGitFile) argv.push('--mount', v.replace('{workspaceGit}', join(ws, '.git'))); continue; }
      argv.push('--mount', `${v.replace('{workspace}', ws)}${staged.readOnly ? ',readonly' : ''}`);
      continue;
    }
    argv.push(t);
  }
  const at = argv.indexOf('run');
  argv.splice(at + 1, 0, '--name', name, '--label', 'arcfactory.container=1');
  if (ws === null) argv.splice(argv.indexOf('-w'), 0, '--tmpfs', `${'/work'}:rw,noexec,nosuid,size=16m`);

  // The brief's text travels in the envelope; the host path of the brief file (inside the private state dir) is not shown to the container.
  const ref = staged.invocation['briefRef'] as { digest: string };
  const shown = { ...staged.invocation, briefRef: { path: 'envelope:brief', digest: ref.digest } };
  const envelope = JSON.stringify({ schemaVersion: 1, kind: ENVELOPE_KIND, invocation: shown, brief: staged.briefText, workspace: CONTAINER_WORKDIR });
  const docker = input.docker ?? 'docker';
  const start = input.spawnProcess ?? ((c, a, o) => spawn(c, a, o) as ChildProcessWithoutNullStreams);
  const child: ChildProcessWithoutNullStreams = start(docker, argv, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
  let stdout = '';
  let stderr = warnings.map((w) => `warning: ${w}\n`).join('');
  let overflow = false;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => { stdout += d; if (stdout.length > MAX_OUT) { overflow = true; child.kill(); } });
  child.stderr.on('data', (d: string) => { if (stderr.length < 8000) stderr += d; });
  child.stdin.on('error', () => { /* the container may exit before it reads */ });
  const killContainer = (): void => { try { spawn(docker, ['kill', name], { stdio: 'ignore', env, windowsHide: true }).on('error', () => undefined); } catch { /* best effort */ } };
  const onAbort = (): void => { killContainer(); child.kill(); };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  child.stdin.end(envelope);
  const code = await new Promise<number>((done) => {
    child.on('error', (e) => { stderr += `could not start ${docker}: ${e.message}\n`; done(127); });
    child.on('close', (c) => done(c ?? 1));
  });
  input.signal?.removeEventListener('abort', onAbort);
  if (code !== 0 || input.signal?.aborted) killContainer(); // a no-op once --rm removed it
  if (overflow) return { code: 1, stdout: '', stderr: `${stderr}the container wrote more than ${MAX_OUT} bytes\n` };
  if (code !== 0) return { code, stdout, stderr };

  if (ws !== null && gitFileBefore !== null) {
    let after: string | null = null;
    try { after = lstatSync(join(ws, '.git')).isFile() ? readFileSync(join(ws, '.git'), 'utf8') : null; } catch { after = null; }
    if (after !== gitFileBefore) return { code: 1, stdout: '', stderr: `${stderr}the worktree's .git pointer file was changed by the container; the result is refused and no git command was run in the workspace\n` };
  }
  if (staged.role !== 'maker' || ws === null) return { code: 0, stdout, stderr };

  let result: Record<string, unknown>;
  try { const parsed: unknown = JSON.parse(stdout); if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object'); result = parsed as Record<string, unknown>; } catch { return { code: 0, stdout, stderr }; }
  if (result['status'] !== 'ok') return { code: 0, stdout, stderr };
  const committed = await commitWork(ws, env);
  if (!committed.ok) return { code: 1, stdout: '', stderr: `${stderr}${committed.error}\n` };
  result['candidateHead'] = committed.head;
  return { code: 0, stdout: `${JSON.stringify(result)}\n`, stderr };
}

/** The same staging and commit the controller's capture performs, so the head the maker reports is the head the controller will find. */
export async function commitWork(dir: string, env: NodeJS.ProcessEnv): Promise<{ ok: true; head: string } | { ok: false; error: string }> {
  const add = await git(dir, ['add', '-A'], env);
  if (add.code !== 0) return { ok: false, error: `git add failed in the workspace: ${add.stderr.trim()}` };
  const staged = await git(dir, ['diff', '--cached', '--quiet'], env);
  if (staged.code === 1) {
    const c = await git(dir, ['-c', 'user.name=arcFactory', '-c', 'user.email=arcfactory@localhost', 'commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'arcFactory container run'], env);
    if (c.code !== 0) return { ok: false, error: `git commit failed in the workspace: ${(c.stderr || c.stdout).trim()}` };
  } else if (staged.code !== 0) return { ok: false, error: `git diff --cached failed in the workspace: ${staged.stderr.trim()}` };
  const head = await git(dir, ['rev-parse', 'HEAD'], env);
  const id = head.stdout.trim();
  if (head.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) return { ok: false, error: `git rev-parse HEAD failed in the workspace: ${head.stderr.trim()}` };
  return { ok: true, head: id };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv: string[]): Promise<number> {
  let docker: string | undefined;
  let i = 0;
  if (argv[0] === '--docker') { docker = argv[1]; i = 2; }
  if (argv[i] !== '--' || docker === '') { process.stderr.write('usage: container-runner.ts [--docker <executable>] -- run <docker run options...> <image> timeout -s KILL <n> sh -c <shell> arcfactory <command...>\n'); return 3; }
  const abort = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => abort.abort());
  const out = await runContainer({
    template: argv.slice(i + 1), stdinText: await readStdin(), cwd: process.cwd(), ...(docker ? { docker } : {}), signal: abort.signal,
    hostUid: typeof process.getuid === 'function' ? process.getuid() : null,
  });
  if (out.stderr) process.stderr.write(out.stderr);
  if (out.stdout) process.stdout.write(out.stdout);
  return out.code;
}

const entry = process.argv[1];
if (entry !== undefined) {
  let same = false;
  try { same = realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch { same = false; }
  if (same) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e: unknown) => { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; });
}
