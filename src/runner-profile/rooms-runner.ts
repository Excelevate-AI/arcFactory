// The launcher the rooms runner profile puts in the project's `runner` slot (docs/ISOLATION.md, "Rooms profile").
//
// arcFactory starts a configured runner with the REPOSITORY as the working directory, the whole Invocation as JSON on stdin, and expects one JSON
// document on stdout. This launcher turns that into one hardened room per invocation with NO credential inside it:
//
//   1. refuses unless its arguments are exactly the rooms profile, the code it imports is the code the profile was generated for (`--closure`), and the
//      host environment variable the owner named holds a usable key (the key is read here, removed from this process's environment, and never printed);
//   2. for a maker: the committed head of the workspace (clean, and equal to the invocation's inputRevision) goes through the pre-copy secret scan, and
//      only then is anything copied; a blocked scan ends the run before any room, proxy or token exists;
//   3. starts the host credential proxy (the key lives only in its closure), issues the room one short-lived session token, and starts a room with no
//      host mount whose only route is the egress gate to that proxy;
//   4. copies the files in, runs the owner's command, and (for a maker whose result is ok) copies the workspace back out through the strict tar guards;
//   5. in a `finally`: revokes the token, destroys the room, sweeps its label, closes the proxy;
//   6. for a maker, writes the returned files into the host worktree and commits them ON THE HOST (the room never sees a git directory), and reports
//      that commit as `candidateHead`, exactly as the Docker profile's launcher does.
//
// It is trusted host code and is not isolated; the room it starts is.

import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCredentialProxy } from '../credproxy/proxy.ts';
import type { CredentialProxy, CredentialProxyOptions } from '../credproxy/types.ts';
import { HardenedContainerDriver } from '../rooms/container-driver.ts';
import { runCommand } from '../rooms/exec.ts';
import type { CommandRunner } from '../rooms/exec.ts';
import { gitRunnerFor, readBlobs } from '../secretscan/gitHead.ts';
import type { GitRunner } from '../secretscan/gitHead.ts';
import { precopyGate } from '../secretscan/precopyGate.ts';
import { MAX_SCAN_BYTES, scanFiles } from '../secretscan/scanner.ts';
import type { ScanInput } from '../secretscan/scanner.ts';
import { commitWork, ENVELOPE_KIND, stageInvocation } from './container-runner.ts';
import type { RunOutput } from './container-runner.ts';
import { MAX_WORKSPACE_KB, runRoomAttempt } from './rooms-attempt.ts';
import type { AttemptDriver, RoomFile } from './rooms-attempt.ts';
import { closureDigest, isPinnedImage, KEY_HEADER, KEY_SHAPE, parseRoomsArgs, ROOM_WORKDIR, RUN_LABEL_KEY, RUNNER_LABEL } from './rooms-config.ts';
import type { RoomsConfig } from './rooms-config.ts';

export interface RoomsDriver extends AttemptDriver {
  sweep(key: string, value: string): Promise<{ containers: string[]; networks: string[] }>;
}

export interface RoomsRunInput {
  /** Everything after the launcher path in the runner block. */
  argv: readonly string[];
  stdinText: string;
  cwd: string;
  /** The environment the key is read from. Default `process.env`; when it is `process.env`, the key variable is removed from it once read. */
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Runs `docker`. Default: the trusted-PATH command runner. */
  runner?: CommandRunner;
  docker?: string;
  /** Test seams. */
  startProxy?: (o: CredentialProxyOptions) => Promise<CredentialProxy>;
  makeDriver?: (labels: Record<string, string>) => RoomsDriver;
  git?: (repo: string) => GitRunner;
  /** The file whose import closure is checked against `--closure`. Default: this file. */
  launcherFile?: string;
  closureOf?: (file: string) => string;
}

const GIT_NAME = /^(?:\.git|git~\d+)$/i;
const MAX_FILES = 200_000;

/** Why a path may not be written into the host worktree: a `.git` component at any depth (host git would treat the room's directory as a repository or aim at its own files). */
export function gitNameProblem(path: string): string | null {
  return path.split('/').some((s) => GIT_NAME.test(s)) ? `the room's output has a path with a ".git" component (${JSON.stringify(path.slice(0, 80))}); refused` : null;
}

/**
 * Throws when a directory component above `parts`' last name is a link or not a directory. `wx` and `rmSync` only protect the final component, so a symlinked
 * directory the maker left in an ignored place (for example `node_modules`) would otherwise carry a write or a delete outside the worktree (review #3, D3).
 * A component that does not exist yet is fine: `mkdirSync` will create a real directory there.
 */
function assertNoLinkedParents(ws: string, parts: readonly string[]): void {
  let cur = ws;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    let st;
    try { st = lstatSync(cur); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${JSON.stringify(parts.slice(0, i + 1).join('/').slice(0, 80))} in the worktree is a link or not a directory; the room's output was not written through it`);
  }
}

/**
 * Writes the room's files into the host worktree so that it holds exactly them: every committed path of the pinned snapshot is removed first (then the
 * directories that became empty), then each returned file is created. A file that would land on something that still exists (an ignored file) is an error,
 * never an overwrite, and no path is written or removed through a link (every parent directory is checked with `lstat`). Throws a plain sentence; the worktree is then in an undefined state and the run is blocked.
 */
export function applyRoomFiles(ws: string, snapshotPaths: readonly string[], files: readonly RoomFile[]): void {
  for (const f of files) { const bad = gitNameProblem(f.path); if (bad !== null) throw new Error(bad); }
  const dirs = new Set<string>();
  for (const p of snapshotPaths) {
    const parts = p.split('/');
    assertNoLinkedParents(ws, parts);
    rmSync(join(ws, ...parts), { force: true });
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try { rmdirSync(join(ws, ...d.split('/'))); } catch { /* not empty, or already gone */ }
  }
  for (const f of files) {
    const target = join(ws, ...f.path.split('/'));
    assertNoLinkedParents(ws, f.path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    try { writeFileSync(target, f.data, { flag: 'wx' }); } catch (e) {
      throw new Error(`could not write ${JSON.stringify(f.path.slice(0, 80))} into the worktree (${(e as NodeJS.ErrnoException).code ?? 'error'}): something that git ignores is already there`);
    }
    if (process.platform !== 'win32' && (f.mode & 0o111) !== 0) chmodSync(target, 0o755);
  }
}

/** The regular files of a directory (not following links), for a role whose workspace is a plain checkout. A link or special file is an error. */
function readTree(dir: string): RoomFile[] {
  const out: RoomFile[] = [];
  let bytes = 0;
  const walk = (d: string, rel: string): void => {
    for (const name of readdirSync(d).sort()) {
      if (rel === '' && name === '.git') continue;
      const abs = join(d, name);
      const path = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`the workspace holds a symlink or junction (${JSON.stringify(path.slice(0, 80))}); a room snapshot cannot carry it`);
      if (st.isDirectory()) { walk(abs, path); continue; }
      if (!st.isFile()) throw new Error(`the workspace holds a special file (${JSON.stringify(path.slice(0, 80))})`);
      if (st.size > MAX_SCAN_BYTES) throw new Error(`the workspace file ${JSON.stringify(path.slice(0, 80))} is too large to scan`);
      bytes += st.size;
      if (out.length >= MAX_FILES || bytes > MAX_WORKSPACE_KB * 1024) throw new Error('the workspace is too large to copy into a room');
      out.push({ path, mode: process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? 0o755 : 0o644, data: readFileSync(abs) });
    }
  };
  walk(dir, '');
  return out;
}

/** True when `stdout` is one JSON object whose status is `ok`: the only result a maker's workspace is copied out for. */
function resultIsOk(stdout: string): boolean {
  try { const v: unknown = JSON.parse(stdout); return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as Record<string, unknown>)['status'] === 'ok'; } catch { return false; }
}

const refuse = (message: string): RunOutput => ({ code: 1, stdout: '', stderr: `${message}\n` });
const tail = (s: string, n = 3000): string => (s.length > n ? `...${s.slice(s.length - n)}` : s);

/** Resolves `docker-bridge` to the default bridge's gateway address (the address a room's gate reaches as the host on Linux). */
async function resolveListenHost(cfg: RoomsConfig, runner: CommandRunner, docker: string): Promise<string> {
  if (cfg.listenHost !== 'docker-bridge') return cfg.listenHost;
  const r = await runner(docker, ['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}}{{"\\n"}}{{end}}'], { timeoutMs: 30_000 });
  const found = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(s));
  if (r.code !== 0 || found === undefined) throw new Error('could not read the gateway address of the default docker bridge network (docker network inspect bridge); set --proxy-listen-host to an address the room gate can reach');
  return found;
}

/** Runs one invocation through a room. Never throws: every failure is a plain sentence on stderr and a non-zero code, with the key and token scrubbed. */
export async function runRooms(input: RoomsRunInput): Promise<RunOutput> {
  const secrets: string[] = [];
  const scrub = (text: string): string => {
    let t = text;
    for (const s of secrets) if (s.length >= 8) t = t.split(s).join('[redacted]').split(JSON.stringify(s).slice(1, -1)).join('[redacted]');
    return t;
  };
  const done = (o: RunOutput): RunOutput => ({ code: o.code, stdout: scrub(o.stdout), stderr: scrub(o.stderr) });
  try {
    return done(await runInner(input, secrets));
  } catch (e) {
    return done(refuse((e as Error).message));
  }
}

async function runInner(input: RoomsRunInput, secrets: string[]): Promise<RunOutput> {
  const parsed = parseRoomsArgs(input.argv);
  if (!parsed.ok) return refuse(`the rooms profile in this runner's arguments is refused:\n${parsed.problems.map((p) => `  - ${p}`).join('\n')}`);
  const cfg = parsed.config;
  const launcherFile = input.launcherFile ?? fileURLToPath(import.meta.url);
  let pin: string;
  try { pin = (input.closureOf ?? closureDigest)(launcherFile); } catch (e) { return refuse(`the launcher's source could not be pinned: ${(e as Error).message}`); }
  if (pin !== cfg.closure) {
    return refuse(`the code this launcher imports is not the code this profile was generated for (pinned ${cfg.closure.slice(0, 12)}, found ${pin.slice(0, 12)}). Regenerate the profile with "arcfactory runner-profile rooms ..." and replace the runner block; a boundary receipt for the old block does not describe this code.`);
  }

  const env = input.env ?? process.env;
  const key = env[cfg.keyEnv];
  if (key === undefined || key === '') {
    return refuse(`the model key is not available: the environment variable ${cfg.keyEnv} is not set in the environment of the process that runs arcFactory. Set it there (the key is read from the host environment, never from a file or from this profile) and run again.`);
  }
  if (!KEY_SHAPE.test(key)) return refuse(`the environment variable ${cfg.keyEnv} is set but is not a usable key (16 to 512 printable characters, no spaces); its value is not shown`);
  secrets.push(key);
  // Nothing this process starts (docker, git) inherits the key.
  if (env === process.env) delete process.env[cfg.keyEnv];
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv[cfg.keyEnv];

  let staged;
  try { staged = stageInvocation(input.stdinText, input.cwd); } catch (e) { return refuse((e as Error).message); }
  const role = staged.role;
  if (role !== 'maker' && role !== 'checker' && role !== 'planner' && role !== 'explorer') return refuse(`the role "${role}" is not one this profile runs`);
  const ws = staged.workspaceDir;
  if (role === 'maker' && ws === null) return refuse('a maker invocation without a workspaceDir in its brief; refused');
  const inv = staged.invocation;

  // ---- what goes into the room, decided before any room, proxy or token exists ----
  let files: RoomFile[] = [];
  let snapshotPaths: string[] = [];
  let gitFileBefore: string | null = null;
  if (ws !== null && role === 'maker') {
    let isFile = false;
    try { isFile = lstatSync(join(ws, '.git')).isFile(); } catch { isFile = false; }
    if (!isFile) return refuse(`the maker workspace ${ws} has no .git pointer file: it is not a linked worktree made by arcFactory; refused`);
    gitFileBefore = readFileSync(join(ws, '.git'), 'utf8');
    const git = input.git ? input.git(ws) : gitRunnerFor(ws);
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (status.code !== 0) return refuse(`git status failed in the workspace: ${status.stderr.trim().split('\n')[0] ?? ''}`);
    if (status.stdout.length > 0) return refuse('the maker workspace has uncommitted or untracked files; the rooms profile copies in only the committed head, so it refuses a workspace that holds anything else');
    const gate = await precopyGate({ repo: ws, ref: 'HEAD', git });
    if (gate.verdict !== 'ok') {
      const lines = gate.findings.slice(0, 20).map((f) => `  - ${f.path}${f.line > 0 ? `:${f.line}` : ''} (${f.ruleId})`);
      return refuse(`the pre-copy secret scan blocked the run; nothing was copied and no room, proxy or token was created: ${gate.reason}${lines.length > 0 ? `\n${lines.join('\n')}${gate.findings.length > 20 ? `\n  ... and ${gate.findings.length - 20} more` : ''}` : ''}\nRemove the secret from the committed head (or accept its digest in the secret scan allow-list) and run again.`);
    }
    if (gate.commit !== inv['inputRevision']) return refuse(`the workspace head ${gate.commit.slice(0, 12)} is not the invocation's inputRevision ${String(inv['inputRevision']).slice(0, 12)}; the rooms profile copies in the pinned head only`);
    const total = gate.files.reduce((n, f) => n + f.size, 0);
    if (gate.files.length > MAX_FILES || total > MAX_WORKSPACE_KB * 1024) return refuse('the committed head is too large to copy into a room');
    let blobs: Map<string, Buffer>;
    try { blobs = await readBlobs(git, gate.files.map((f) => f.oid)); } catch (e) { return refuse(`the committed files could not be read: ${(e as Error).message}`); }
    files = gate.files.map((f) => ({ path: f.path, mode: f.mode, data: blobs.get(f.oid)! }));
    snapshotPaths = gate.files.map((f) => f.path);
  } else if (ws !== null) {
    try { files = readTree(ws); } catch (e) { return refuse((e as Error).message); }
    const inputs: ScanInput[] = files.map((f) => ({ path: f.path, content: f.data }));
    const scan = scanFiles(inputs);
    if (scan.findings.length > 0) {
      const lines = scan.findings.slice(0, 20).map((f) => `  - ${f.path}${f.line > 0 ? `:${f.line}` : ''} (${f.ruleId})`);
      return refuse(`the pre-copy secret scan blocked the run; nothing was copied and no room, proxy or token was created: ${scan.findings.length} finding(s) in the workspace\n${lines.join('\n')}`);
    }
  }

  // ---- docker, images and the proxy's address ----
  const runner = input.runner ?? runCommand;
  const docker = input.docker ?? 'docker';
  // Review #3, L4: an image that is only a tag can be rebuilt or repointed after the boundary receipt was measured, and the receipt would still match.
  // Both images must be named by content, so the id is part of the runner digest the receipt binds, and the room runs exactly that image.
  for (const [what, image] of [['room image', cfg.image], ['gate image', cfg.gateImage]] as const) {
    if (!isPinnedImage(image)) {
      return refuse(`the ${what} ${image} is a tag, which can be rebuilt or repointed without changing this profile or the boundary receipt, so the launcher will not run it. Pin it by id: docker image inspect --format "{{.Id}}" ${image}, then regenerate the block with "arcfactory runner-profile rooms ... --image sha256:<id> --gate-image sha256:<id>" (or add --resolve-images to do that for you), put it in .arcfactory/project.json and run "arcfactory boundary-check" again, because the digest changes.`);
    }
  }
  for (const image of [cfg.image, cfg.gateImage]) {
    const r = await runner(docker, ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 30_000 });
    if (r.code !== 0) return refuse(`the image ${image} is not present locally (the rooms profile never pulls); build or load it first${r.stderr.trim() === '' ? '' : `: ${r.stderr.trim().split('\n')[0]}`}`);
    if (image.startsWith('sha256:') && r.stdout.trim() !== image) return refuse(`the local image ${image} reports the id ${r.stdout.trim() || '(none)'}; it is not the image this profile pinned, so nothing was started`);
  }
  const listenHost = await resolveListenHost(cfg, runner, docker);

  const runId = `${String(inv['invocationId'] ?? 'run').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 40)}-${randomBytes(4).toString('hex')}`;
  const labels = { [RUNNER_LABEL.key]: RUNNER_LABEL.value, [RUN_LABEL_KEY]: runId };
  const driver = input.makeDriver ? input.makeDriver(labels) : new HardenedContainerDriver({ runner, docker, labels, gateImage: cfg.gateImage, dockerTimeoutMs: 120_000 });
  const start = input.startProxy ?? startCredentialProxy;
  const proxy = await start({
    allowlist: { model: ['api.anthropic.com'], packages: [] },
    spendCapUsd: cfg.spendCapUsd,
    priceUsdPerMTok: { input: cfg.priceInputUsdPerMTok, output: cfg.priceOutputUsdPerMTok },
    credential: { header: KEY_HEADER, value: key },
    listenHost,
    ...(cfg.routes ? { routes: cfg.routes } : {}),
    ...(cfg.models ? { allowedModels: cfg.models } : {}),
    ...(cfg.upstream ? { upstream: cfg.upstream } : {}),
  });

  const ref = inv['briefRef'] as { digest: string };
  const shown = { ...inv, briefRef: { path: 'envelope:brief', digest: ref.digest } };
  const envelope = JSON.stringify({ schemaVersion: 1, kind: ENVELOPE_KIND, invocation: shown, brief: staged.briefText, workspace: ROOM_WORKDIR });
  const taskId = String(inv['invocationId'] ?? 'run').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64) || 'run';

  let result: RunOutput;
  let cleanup: string | null = null;
  try {
    const attempt = await runRoomAttempt({
      driver, proxy, image: cfg.image, files, command: cfg.command, input: envelope, timeoutMs: cfg.maxSeconds * 1000,
      tokenTtlMs: Math.min(24 * 3600_000, (cfg.maxSeconds + 300) * 1000), limits: { memory: cfg.memory, pids: cfg.pids, cpus: cfg.cpus },
      env: { ARCFACTORY_TASK_ID: taskId }, collect: (stdout) => role === 'maker' && resultIsOk(stdout), ...(input.signal ? { signal: input.signal } : {}),
      onToken: (t) => { secrets.push(t); },
    });
    cleanup = attempt.cleanupError;
    result = withProxyUsage(await finish(attempt.outcome, { staged: { role, ws }, cfg, snapshotPaths, gitFileBefore, env: childEnv, proxy }), proxy);
  } finally {
    // The room and its token are already gone (runRoomAttempt); this is the belt for a failure that happened mid-way, then the proxy closes.
    try { await driver.sweep(RUN_LABEL_KEY, runId); } catch (e) { cleanup = `${cleanup === null ? '' : `${cleanup}; `}sweep failed: ${(e as Error).message}`; }
    await proxy.close().catch(() => undefined);
  }
  const spent = `rooms: ${proxy.usage.requests} model call(s) through the proxy, an estimated $${proxy.spentUsd.toFixed(4)} metered against the advisory $${cfg.spendCapUsd} cap${proxy.capExceeded ? ' (the cap was reached or a call could not be metered)' : ''}; ${proxy.events.filter((e) => e.kind === 'deny').length} request(s) refused`;
  const warn = cleanup === null ? '' : `warning: room cleanup did not finish (${cleanup}). Remove what is left with: node ${launcherFile} --sweep\n`;
  return { code: result.code, stdout: result.stdout, stderr: `${warn}${result.stderr}${spent}\n` };
}

/**
 * The launcher, not the room, says what the room's model calls cost: the proxy's meter is written into the result's `usage`
 * and replaces anything the room printed there. A result that is not a JSON object is passed through unchanged.
 */
function withProxyUsage(out: RunOutput, proxy: CredentialProxy): RunOutput {
  if (out.code !== 0) return out;
  let v: unknown;
  try { v = JSON.parse(out.stdout); } catch { return out; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return out;
  (v as Record<string, unknown>)['usage'] = {
    requests: proxy.usage.requests, inputTokens: proxy.usage.inputTokens, outputTokens: proxy.usage.outputTokens,
    estimatedUsd: Number(proxy.spentUsd.toFixed(6)), source: 'proxy', ...(proxy.unmetered !== null ? { incomplete: true } : {}),
  };
  return { ...out, stdout: `${JSON.stringify(v)}\n` };
}

async function finish(
  outcome: Awaited<ReturnType<typeof runRoomAttempt>>['outcome'],
  c: { staged: { role: string; ws: string | null }; cfg: RoomsConfig; snapshotPaths: string[]; gitFileBefore: string | null; env: NodeJS.ProcessEnv; proxy: CredentialProxy },
): Promise<RunOutput> {
  if (outcome.kind === 'cancelled') return refuse('the run was cancelled; the room was destroyed and its token revoked');
  if (outcome.kind === 'timeout') return refuse(`the room command did not finish within ${c.cfg.maxSeconds} seconds; the room was destroyed and its token revoked`);
  if (outcome.exitCode !== 0) return { code: outcome.exitCode === null || outcome.exitCode === 0 ? 1 : outcome.exitCode, stdout: '', stderr: `the room command exited with ${outcome.exitCode === null ? 'no exit code' : `code ${outcome.exitCode}`}\n${tail(outcome.stderr)}\n` };
  if (c.staged.role !== 'maker' || c.staged.ws === null) return { code: 0, stdout: outcome.stdout, stderr: '' };

  let parsedResult: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(outcome.stdout);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
    parsedResult = v as Record<string, unknown>;
  } catch { return { code: 0, stdout: outcome.stdout, stderr: '' }; }
  if (parsedResult['status'] !== 'ok') return { code: 0, stdout: outcome.stdout, stderr: '' };
  if (outcome.collectError !== null) return refuse(`the room's workspace was not accepted: ${outcome.collectError}`);
  if (outcome.files === null) return refuse('the room produced no workspace to copy out');

  const ws = c.staged.ws;
  try { applyRoomFiles(ws, c.snapshotPaths, outcome.files); } catch (e) { return refuse(`the room's output was not applied: ${(e as Error).message}. The workspace may be partly changed; nothing was committed.`); }
  if (c.gitFileBefore !== null) {
    let after: string | null = null;
    try { after = lstatSync(join(ws, '.git')).isFile() ? readFileSync(join(ws, '.git'), 'utf8') : null; } catch { after = null; }
    if (after !== c.gitFileBefore) return refuse("the worktree's .git pointer file changed while the room's output was applied; the result is refused and no git command was run in the workspace");
  }
  const committed = await commitWork(ws, c.env);
  if (!committed.ok) return refuse(committed.error);
  parsedResult['candidateHead'] = committed.head;
  return { code: 0, stdout: `${JSON.stringify(parsedResult)}\n`, stderr: '' };
}

/** Removes every room, gate and network that carries the rooms runner label, for cleanup after a launcher that was killed. */
export async function sweepRooms(o: { runner?: CommandRunner; docker?: string } = {}): Promise<{ containers: string[]; networks: string[] }> {
  const driver = new HardenedContainerDriver({ runner: o.runner ?? runCommand, ...(o.docker ? { docker: o.docker } : {}), dockerTimeoutMs: 120_000 });
  return driver.sweep(RUNNER_LABEL.key, RUNNER_LABEL.value);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === '--sweep' && argv.length === 1) {
    const gone = await sweepRooms();
    process.stdout.write(`removed ${gone.containers.length} container(s) and ${gone.networks.length} network(s) labelled ${RUNNER_LABEL.key}=${RUNNER_LABEL.value}\n`);
    return 0;
  }
  const abort = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => abort.abort());
  const out = await runRooms({ argv, stdinText: await readStdin(), cwd: process.cwd(), signal: abort.signal });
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
