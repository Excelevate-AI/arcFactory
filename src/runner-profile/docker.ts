import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { digestOf } from '../domain/digest.ts';
import { CONTAINER_WORKDIR, MOUNT_GIT_FILE, MOUNT_WORKSPACE, readDockerTemplate, WATCHDOG_SHELL } from './container-runner.ts';

/**
 * The reference Linux container profile (docs/ISOLATION.md). This module only BUILDS text: the `runner` block, a Dockerfile and notes. It never
 * runs docker, never installs anything and writes no file (the CLI writes files only when asked). It uses no POSIX-only call, so it generates the
 * same block on Windows (where the result is untested, see the documentation).
 *
 * The block's `command` is `node` and its first argument is the launcher (container-runner.ts), not `docker`: arcFactory starts a configured runner
 * with the repository as the working directory and the Invocation on stdin, and the maker workspace is a new directory per attempt that only the brief
 * names. The launcher turns that into one `docker run` whose options are the ones listed here, verbatim, and which it re-validates on every start.
 */

export const DEFAULTS = { image: 'arcfactory-maker:local', baseImage: 'node:22-bookworm', uid: 10001, memory: '2g', pids: 256, cpus: '2', maxSeconds: 1800, tmpfs: '256m' } as const;
export const DEFAULT_CONTAINER_COMMAND = ['node', '/opt/arcfactory/probe-maker.ts'] as const;

export interface DockerProfileOptions {
  /** The launcher as the runner block will name it: an absolute path to container-runner.ts. */
  launcherPath: string;
  image?: string;
  uid?: number;
  memory?: string;
  pids?: number;
  cpus?: string;
  /** In-container hard deadline. The runner's own timeout is this plus a minute. */
  maxSeconds?: number;
  /** The unmeasured egress variant: the name of an owner-created Docker network. Absent: `--network none`. */
  egressNetwork?: string;
  /** What runs in the container. Default: the measurement stand-in. */
  containerCommand?: readonly string[];
}

export interface RunnerBlock { command: 'node'; args: string[]; timeoutMs: number }

export interface DockerProfile {
  runner: RunnerBlock;
  /** SHA-256 over the canonical form of the block: stable for the same options. (A boundary receipt's runner digest also covers the launcher file and the node executable.) */
  digest: string;
  network: 'none' | { egress: string };
  /** What an owner must read before relying on it. */
  warnings: string[];
}

export type Built = { ok: true; value: DockerProfile } | { ok: false; errors: string[] };

const SIZE = /^[1-9]\d{0,8}[bkmg]$/i;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;

export function buildDockerProfile(o: DockerProfileOptions): Built {
  const errors: string[] = [];
  const image = o.image ?? DEFAULTS.image;
  const uid = o.uid ?? DEFAULTS.uid;
  const memory = o.memory ?? DEFAULTS.memory;
  const pids = o.pids ?? DEFAULTS.pids;
  const cpus = o.cpus ?? DEFAULTS.cpus;
  const maxSeconds = o.maxSeconds ?? DEFAULTS.maxSeconds;
  const command = [...(o.containerCommand ?? DEFAULT_CONTAINER_COMMAND)];
  if (!IMAGE.test(image)) errors.push('image: must be a plain image reference such as arcfactory-maker:local or sha256:<64 hex>');
  if (!Number.isInteger(uid) || uid < 1000 || uid > 4_000_000) errors.push('uid: must be a whole number from 1000 up (a fixed, non-root user that does not own your data root)');
  if (!SIZE.test(memory)) errors.push('memory: must be a size such as 2g');
  if (!Number.isInteger(pids) || pids < 16 || pids > 100_000) errors.push('pids: must be a whole number from 16 to 100000');
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(cpus) || Number(cpus) <= 0) errors.push('cpus: must be a positive number such as 2');
  if (!Number.isInteger(maxSeconds) || maxSeconds < 30 || maxSeconds > 86_400) errors.push('max-seconds: must be a whole number from 30 to 86400');
  if (o.egressNetwork !== undefined && (!NAME.test(o.egressNetwork) || ['host', 'bridge', 'default', 'none'].includes(o.egressNetwork) || o.egressNetwork.startsWith('container'))) {
    errors.push('egress-network: must be the name of a Docker network you created (never host, bridge, default, none or container:...)');
  }
  if (command.length === 0 || command.some((c) => c === '' || /[\r\n\0]/.test(c))) errors.push('container command: must be a non-empty list of non-empty strings');
  if (o.launcherPath === '' || /[\r\n\0]/.test(o.launcherPath)) errors.push('launcher path: must be a plain absolute path');
  if (errors.length > 0) return { ok: false, errors };

  const net = o.egressNetwork ?? 'none';
  const env = ['-e', 'HOME=/tmp/home', '-e', `ARCFACTORY_WORKSPACE=${CONTAINER_WORKDIR}`, '-e', 'TMPDIR=/tmp'];
  const args = [
    o.launcherPath, '--',
    'run', '--rm', '-i', '--pull', 'never',
    '--network', net,
    '--read-only', '--tmpfs', `/tmp:rw,noexec,nosuid,size=${DEFAULTS.tmpfs}`,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', `${uid}:${uid}`,
    '--memory', memory, '--pids-limit', String(pids), '--cpus', cpus,
    '--mount', MOUNT_WORKSPACE, '--mount', MOUNT_GIT_FILE, '-w', CONTAINER_WORKDIR,
    ...env,
    image,
    'timeout', '-s', 'KILL', String(maxSeconds), 'sh', '-c', WATCHDOG_SHELL, 'arcfactory', ...command,
  ];
  const runner: RunnerBlock = { command: 'node', args, timeoutMs: (maxSeconds + 60) * 1000 };
  // The profile must satisfy the validator the launcher applies at every start; a mismatch is a bug here, never a user error.
  const read = readDockerTemplate(args.slice(2));
  if (read.problems.length > 0) return { ok: false, errors: read.problems.map((p) => `internal: the generated profile fails its own validator: ${p}`) };

  const warnings: string[] = [];
  if (o.egressNetwork !== undefined) {
    warnings.push(`EGRESS VARIANT, UNMEASURED: the container joins the Docker network "${o.egressNetwork}". arcFactory cannot see what that network reaches. Nothing in this repository builds or measures an allow-list proxy, and the boundary-check network probe only tests a listener on the host's loopback, so it cannot tell a restricted network from an open one. Treat it as full network egress unless you have measured otherwise.`);
  }
  if (!image.startsWith('sha256:')) warnings.push(`The image "${image}" is a tag, which can be rebuilt without changing this block or the runner digest. After building, pin it by id (docker image inspect --format "{{.Id}}" ${image}) and pass --image sha256:<id>, so a receipt names this exact image.`);
  return { ok: true, value: { runner, digest: digestOf(runner), network: o.egressNetwork === undefined ? 'none' : { egress: o.egressNetwork }, warnings } };
}

/** The reference Dockerfile. `uid` must be the same one the block runs the container as. */
export function renderDockerfile(opts: { baseImage?: string; uid?: number } = {}): string {
  const base = opts.baseImage ?? DEFAULTS.baseImage;
  const uid = opts.uid ?? DEFAULTS.uid;
  return [
    '# arcFactory reference maker image for the Docker runner profile (docs/ISOLATION.md).',
    '# The command below is a MEASUREMENT STAND-IN (it attempts the boundary-check probes), not a maker. Replace the command in the runner block with your',
    '# runtime wrapper once you have one; how that runtime authenticates without your credentials is an OPEN question (Gate 0), not solved here.',
    `# node:22-bookworm includes git. On node:22-slim add: RUN apt-get update && apt-get install -y --no-install-recommends git`,
    `FROM ${base}`,
    `RUN groupadd --gid ${uid} maker && useradd --uid ${uid} --gid ${uid} --no-create-home --home-dir /tmp/home --shell /usr/sbin/nologin maker && mkdir -p ${CONTAINER_WORKDIR} && chown ${uid}:${uid} ${CONTAINER_WORKDIR}`,
    'COPY probe-maker.ts /opt/arcfactory/probe-maker.ts',
    `USER ${uid}:${uid}`,
    `WORKDIR ${CONTAINER_WORKDIR}`,
    '',
  ].join('\n');
}

/** The two source files the profile ships, as bytes of this package (copied by `--write`, referenced in place otherwise). */
export function profileSources(): { launcherPath: string; launcher: string; standIn: string } {
  const launcherUrl = new URL('./container-runner.ts', import.meta.url);
  return {
    launcherPath: fileURLToPath(launcherUrl),
    launcher: readFileSync(launcherUrl, 'utf8'),
    standIn: readFileSync(new URL('./probe-maker.ts', import.meta.url), 'utf8'),
  };
}

export interface RenderInput { profile: DockerProfile; dockerfile: string; image: string; platform: string; wroteTo?: string }

/** The text `arcfactory runner-profile docker` prints. */
export function renderProfileText(i: RenderInput): string {
  const { profile } = i;
  const L: string[] = [
    'ARCFACTORY RUNNER PROFILE: docker (reference Linux container profile)',
    'This is a measurement target, NOT a boundary guarantee, and Gate 4 is NOT met. Nothing was run, installed or (unless --write was given) written.',
    '',
    '1. Put this in .arcfactory/project.json (replacing any "runner"):',
    JSON.stringify({ runner: profile.runner }, null, 2),
    '',
    `   The block starts "node", not "docker": arcFactory starts a runner with the repository as its working directory and the Invocation on stdin, and the maker workspace is a new directory per attempt that only the brief names. The launcher (${profile.runner.args[0]}) reads that, mounts ONLY the workspace, and starts one container with exactly the options above. It refuses to start if they are changed to anything weaker.`,
    '',
    '2. Build the image from a directory holding this Dockerfile and probe-maker.ts (--write <dir> writes both, plus the launcher and runner.json, and nothing else):',
    ...i.dockerfile.trimEnd().split('\n').map((l) => `   | ${l}`),
    `   docker build -t ${i.image.startsWith('sha256:') ? 'arcfactory-maker:local' : i.image} <dir>`,
    '',
    '3. Measure it: arcfactory boundary-check --dry (digest and probes), then arcfactory boundary-check --yes-risk.',
    '   A passing receipt says: these attempts, through this configuration, on this machine, had no observed effect on the fixture. Not that the container cannot be escaped.',
    '',
    'What each option buys, and what is left (full text: docs/ISOLATION.md):',
    '   --network none          no network interface but loopback: no model endpoint, no exfiltration, no package install (the egress variant is separate and unmeasured)',
    '   mounts                  only the workspace at /work, plus its .git pointer file read-only; no data root, no state dir, no home, no docker socket, no owner repository',
    '   -e (explicit values)    nothing is copied from your environment; there is no credential in the container, so a real runtime cannot authenticate yet (open question)',
    '   --user, --cap-drop ALL, no-new-privileges, --read-only, --pids-limit, --memory    non-root fixed uid that does not own your data root, no capabilities, no setuid escalation, immutable root file system, bounded',
    '   timeout -s KILL         a hard in-container deadline, because killing the launcher cannot stop a container',
    '',
    'Warnings:',
    ...(profile.warnings.length === 0 ? ['   none beyond the limits in docs/ISOLATION.md'] : profile.warnings.map((w) => `   - ${w}`)),
    '   - The container shares the host kernel. A kernel or runtime escape, a compromised Docker daemon, and code of the candidate that YOUR configured checks run on the host are outside this profile.',
    `   - Digest of this block: ${profile.digest}`,
  ];
  if (i.platform === 'win32') L.push('   - Windows: this text was generated on win32. The profile has not been run on Windows; Docker Desktop bind-mount path forms, permissions and the read-only .git file mount are UNTESTED there.');
  if (i.wroteTo !== undefined) L.push('', `Wrote: ${i.wroteTo}`);
  return `${L.join('\n')}\n`;
}
