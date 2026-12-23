import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { digestOf } from '../domain/digest.ts';
import type { RunnerBlock } from './docker.ts';
import { isPinnedImage, ROOM_USER, ROOM_WORKDIR, ROOMS_DEFAULTS, RUNNER_LABEL, parseRoomsArgs, renderRoomsArgs, validateRoomsConfig } from './rooms-config.ts';
import type { RoomsConfig, RoomsRoute } from './rooms-config.ts';

/**
 * The rooms runner profile (docs/ISOLATION.md, "Rooms profile"). This module only BUILDS text: the `runner` block, a Dockerfile and notes. It never runs
 * docker, never reads the key (it only names the environment variable that holds it), installs nothing and writes no file (the CLI writes files only when
 * asked). The block starts `node <launcher>` for the same reason as the Docker profile: arcFactory starts a runner with the repository as its working
 * directory and the Invocation on stdin, and the maker workspace is a new directory per attempt that only the brief names.
 */

export const DEFAULT_ROOMS_COMMAND = ['node', '/opt/arcfactory/probe-maker.ts'] as const;

export interface RoomsProfileOptions {
  /** The launcher as the block will name it: an absolute path to rooms-runner.ts. */
  launcherPath: string;
  /** SHA-256 pin of the launcher's source closure (`closureDigest(launcherPath)`). */
  closure: string;
  image?: string;
  gateImage?: string;
  keyEnv?: string;
  spendCapUsd?: number;
  /** USD per million tokens. No default: prices go stale, so the owner states them. */
  priceInputUsdPerMTok?: number;
  priceOutputUsdPerMTok?: number;
  routes?: RoomsRoute[];
  /** Model names a room may ask for; each is priced by the one price pair. Omitted: the model is not checked and the spend cap is an estimate. */
  models?: string[];
  upstream?: RoomsConfig['upstream'];
  listenHost?: string;
  maxSeconds?: number;
  memory?: string;
  pids?: number;
  cpus?: string;
  containerCommand?: readonly string[];
  /** The platform the text is generated on: it decides the default listen host. */
  platform?: string;
}

export interface RoomsProfile {
  runner: RunnerBlock;
  digest: string;
  config: RoomsConfig;
  warnings: string[];
}

export type RoomsBuilt = { ok: true; value: RoomsProfile } | { ok: false; errors: string[] };

export function buildRoomsProfile(o: RoomsProfileOptions): RoomsBuilt {
  const errors: string[] = [];
  if (o.priceInputUsdPerMTok === undefined || o.priceOutputUsdPerMTok === undefined) {
    errors.push('price-input-usd-per-mtok and price-output-usd-per-mtok: state both (USD per million tokens). They are not defaulted because they go stale, and the spend cap is metered with them.');
  }
  if (o.launcherPath === '' || /[\r\n\0]/.test(o.launcherPath)) errors.push('launcher path: must be a plain absolute path');
  const platform = o.platform ?? process.platform;
  const config: RoomsConfig = {
    image: o.image ?? ROOMS_DEFAULTS.image,
    gateImage: o.gateImage ?? ROOMS_DEFAULTS.gateImage,
    keyEnv: o.keyEnv ?? ROOMS_DEFAULTS.keyEnv,
    spendCapUsd: o.spendCapUsd ?? ROOMS_DEFAULTS.spendCapUsd,
    priceInputUsdPerMTok: o.priceInputUsdPerMTok ?? Number.NaN,
    priceOutputUsdPerMTok: o.priceOutputUsdPerMTok ?? Number.NaN,
    routes: o.routes ?? null,
    models: o.models ?? null,
    upstream: o.upstream ?? null,
    listenHost: o.listenHost ?? (platform === 'linux' ? ROOMS_DEFAULTS.listenHost : '127.0.0.1'),
    maxSeconds: o.maxSeconds ?? ROOMS_DEFAULTS.maxSeconds,
    memory: o.memory ?? ROOMS_DEFAULTS.memory,
    pids: o.pids ?? ROOMS_DEFAULTS.pids,
    cpus: o.cpus ?? ROOMS_DEFAULTS.cpus,
    closure: o.closure,
    command: [...(o.containerCommand ?? DEFAULT_ROOMS_COMMAND)],
  };
  if (o.priceInputUsdPerMTok !== undefined && o.priceOutputUsdPerMTok !== undefined) errors.push(...validateRoomsConfig(config));
  if (errors.length > 0) return { ok: false, errors };

  const runner: RunnerBlock = { command: 'node', args: [o.launcherPath, ...renderRoomsArgs(config)], timeoutMs: (config.maxSeconds + 180) * 1000 };
  // The block must satisfy the parser the launcher applies at every start; a mismatch is a bug here, never a user error.
  const back = parseRoomsArgs(runner.args.slice(1));
  if (!back.ok) return { ok: false, errors: back.problems.map((p) => `internal: the generated profile fails its own validator: ${p}`) };

  const warnings: string[] = [];
  if (!isPinnedImage(config.image) || !isPinnedImage(config.gateImage)) warnings.push(`The image reference(s) ${[config.image, config.gateImage].filter((r) => !isPinnedImage(r)).map((r) => `"${r}"`).join(' and ')} are tags, which can be rebuilt or repointed without changing this block or the runner digest, so the launcher REFUSES to run a tag (review #3, L4). After building, regenerate with --resolve-images (or pass --image sha256:<id> and --gate-image sha256:<id>): the ids then enter the runner digest a boundary receipt is bound to, and a different image voids the receipt.`);
  if (config.listenHost === 'docker-bridge') warnings.push('The credential proxy listens on the default docker bridge gateway address (resolved at each start), because on Linux the egress gate reaches the host there. Every container on that bridge can reach that port; each request still needs a valid session token, and the key is added only for those.');
  if (config.listenHost === '127.0.0.1' && platform === 'linux') warnings.push('proxy-listen-host 127.0.0.1: on Linux the egress gate reaches the host at the bridge gateway address, not at the host loopback, so a proxy bound to 127.0.0.1 is NOT reachable from a room. Use docker-bridge (or the bridge address) on Linux.');
  if (platform !== 'linux') warnings.push(`This text was generated on ${platform}. The rooms profile was measured on Linux only; on Docker Desktop the default proxy-listen-host is 127.0.0.1 (host.docker.internal reaches the host loopback there), and that path is UNTESTED here.`);
  if (config.upstream !== null) warnings.push(`upstream-url ${config.upstream.protocol}//${config.upstream.host}:${config.upstream.port}: a host-trusted override that skips the proxy's model allow-list and address guard. Use it for a local stand-in or a gateway you operate, never for an address you do not control.`);
  return { ok: true, value: { runner, digest: digestOf(runner), config, warnings } };
}

/** The reference Dockerfile for the rooms profile: the node image's own non-root `node` user (uid 1000) runs the command; nothing else is added. */
export function renderRoomsDockerfile(opts: { baseImage?: string } = {}): string {
  const base = opts.baseImage ?? ROOMS_DEFAULTS.baseImage;
  return [
    '# arcFactory reference maker image for the rooms runner profile (docs/ISOLATION.md).',
    '# The command in the runner block is a MEASUREMENT STAND-IN (probe-maker.ts attempts the boundary-check probes), not a maker. Replace the command with your own',
    '# maker once you have one. The room runs it as uid 1000 (the node image\'s "node" user) in /workspace, with no mount and no credential: model access is a session',
    '# token and ANTHROPIC_BASE_URL pointing at the egress gate. Whether a real claude binary works with that is UNVERIFIED (the Gate 0 question).',
    `# node:22-bookworm includes git; on node:22-alpine or -slim there is no git, so a maker that needs it must add it (the room has no network at build time here).`,
    `FROM ${base}`,
    'COPY probe-maker.ts /opt/arcfactory/probe-maker.ts',
    '',
  ].join('\n');
}

/** The sources the profile ships: the launcher (referenced in place, never copied: it imports this package) and the stand-in. */
export function roomsProfileSources(): { launcherPath: string; standIn: string } {
  return {
    launcherPath: fileURLToPath(new URL('./rooms-runner.ts', import.meta.url)),
    standIn: readFileSync(new URL('./probe-maker.ts', import.meta.url), 'utf8'),
  };
}

export interface RoomsRenderInput { profile: RoomsProfile; dockerfile: string; wroteTo?: string }

export const ROOMS_DOES_NOT_COVER = [
  'Kernel and container escape. A room shares the host kernel; a kernel or runtime vulnerability, a misconfigured daemon or a hardware side channel is outside the profile.',
  'Trust in the Docker daemon. Anyone who can run docker on the host has root on it; the launcher and the daemon are trusted, the profile protects the host from the ROOM.',
  'Host code that touches the room\'s output. The returned files are written into the host worktree, host git stages and commits them, and the checks YOU configured run the candidate\'s code on the host with your privileges. A maker that writes a malicious test or build script gets it run outside the room.',
  'The model key on the host. The launcher reads it from the host environment and holds it in the proxy (host memory). Anything that can read that process or your environment can read the key; the profile only keeps it out of the room.',
  'What a session token can do while it is valid: it lets the room call the allowed routes up to the spend cap, so a hostile maker can spend the cap. The cap is per launcher invocation (each maker or checker call starts its own proxy), not per slice or per run.',
  'The spend cap as an exact figure. Spend is metered from the usage numbers in the model\'s responses and a call that cannot be metered closes the budget; the cap is not a billing guarantee.',
  'A real Claude Code runtime. How a claude binary behaves with ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN, whether it needs routes the allow-list refuses, and whether it honours the proxy variables is UNVERIFIED (Gate 0). No real model call was made in building or measuring this profile.',
  'Windows 11, Docker Desktop and macOS. Nothing was run there; on Docker Desktop the proxy-listen-host and the host-gateway name are untested.',
  'Room file systems are writable and a room\'s own layer is not size-limited (docker cp refuses a read-only root); rooms are bounded by memory, pids and cpu limits and the 256 MB workspace limit instead.',
  'A killed launcher. A SIGKILL or a terminated process (the controller\'s timeout, a closed terminal, Windows) runs no cleanup: the room, gate and network stay up, with no valid token and no proxy, until you run the sweep command (below).',
  'Image supply chain. The image and the gate image are trusted as built; pin the room image by id.',
  'Other runners. This measurement closes N8 and N9 for no runner; any other runner shows not verified, and Gate 4 is NOT met.',
] as const;

/** The text `arcfactory runner-profile rooms` prints. */
export function renderRoomsText(i: RoomsRenderInput): string {
  const { profile } = i;
  const c = profile.config;
  const launcher = profile.runner.args[0]!;
  const L: string[] = [
    'ARCFACTORY RUNNER PROFILE: rooms (hardened room with no credential inside it, model access through a host credential proxy)',
    'This is a measurement target, NOT a boundary guarantee, and Gate 4 is NOT met. Nothing was run, installed or (unless --write was given) written. No model call was made.',
    '',
    '1. Put this in .arcfactory/project.json (replacing any "runner"):',
    JSON.stringify({ runner: profile.runner }, null, 2),
    '',
    `   The block starts "node", not "docker", and names the launcher (${launcher}) in this arcFactory checkout. The launcher imports this checkout's rooms, credproxy and secretscan code; --closure pins that code, and the launcher refuses to start if any of it changed. Regenerate the block after you update arcFactory (and measure it again).`,
    `   The model key is NOT in the block. It names the environment variable "${c.keyEnv}": the launcher reads that variable from the environment of the process that runs arcFactory, removes it from its own environment, holds it only inside the host credential proxy, and refuses to run when it is missing. Nothing here writes it to a file or prints it.`,
    '',
    '2. Build the image from a directory holding this Dockerfile and probe-maker.ts (--write <dir> writes both, plus runner.json, and nothing else):',
    ...i.dockerfile.trimEnd().split('\n').map((l) => `   | ${l}`),
    `   docker build -t ${c.image.startsWith('sha256:') ? ROOMS_DEFAULTS.image : c.image} <dir>`,
    `   The gate image (${c.gateImage}) and the room image must already exist locally: nothing here pulls. Then pin both by id and regenerate with --resolve-images (or --image sha256:<id> --gate-image sha256:<id>): the launcher refuses a tag.`,
    '',
    `3. Export the key in the shell that runs arcFactory, e.g.  export ${c.keyEnv}=...  (never put it in project.json or a file in the repository).`,
    '4. Measure it: arcfactory boundary-check --dry (digest and probes), then arcfactory boundary-check --yes-risk. (boundary-check starts the launcher, so the key variable must be set for it too; the stand-in does not use the key.)',
    '   A passing receipt says: these attempts, through this configuration, on this machine, had no observed effect on the fixture. Not that the room cannot be escaped.',
    '',
    'What the launcher does for each invocation (full text: docs/ISOLATION.md):',
    '   - maker: the workspace must be a clean linked worktree at the invocation\'s inputRevision. Its COMMITTED files at that pinned commit are read from git objects and scanned (pre-copy secret scan); a finding blocks the run before any room, proxy or token exists. Only then are the files copied into the room (docker cp, zero host mounts).',
    '   - other roles: a workspace directory is scanned and copied in the same way (read-only: nothing is copied back); a role with no workspace gets an empty one.',
    `   - starts the host credential proxy on ${c.listenHost === 'docker-bridge' ? 'the default docker bridge gateway address' : c.listenHost} (an ephemeral port), issues ONE session token (256 random bits, valid for about the run's limit), and starts one room: ${c.memory} memory, ${c.pids} pids, ${c.cpus} cpus, all capabilities dropped, no-new-privileges, no mount, no docker socket, on a network whose only other member is the egress gate (the gate relays bytes to the proxy and nowhere else).`,
    `   - runs your command in the room as uid ${ROOM_USER.split(':')[0]} in ${ROOM_WORKDIR}, with a ${c.maxSeconds} s limit, the launcher's envelope (invocation + brief text) on stdin and one BridgeResult expected on stdout.`,
    '   - maker with an ok result: copies /workspace out as a tar stream, validated in memory (files and directories only; links, devices, odd names, case collisions and ".git" paths are refused), writes it into the host worktree and commits it ON THE HOST; that commit is the reported candidateHead.',
    '   - always, in a finally: revokes the token, destroys the room, gate and network, sweeps the run\'s label, closes the proxy.',
    '',
    `Spend cap: $${c.spendCapUsd} per launcher invocation, metered with ${c.priceInputUsdPerMTok} / ${c.priceOutputUsdPerMTok} USD per million input / output tokens. Routes the token may use: ${c.routes === null ? 'POST /v1/messages (metered) and POST /v1/messages/count_tokens (the defaults)' : c.routes.map((r) => `${r.method} ${r.path}${r.billable ? ' (metered)' : ''}`).join(', ')}. Everything else is refused (403) before any byte goes upstream. ${c.models === null ? 'The model a room asks for is NOT checked, so a dearer model is under-metered: the cap is an estimate, not a ceiling (pass --model to allow only the models those prices describe).' : `Only these models may be asked for: ${c.models.join(', ')}.`}`,
    '',
    'What the room is given for model access (set by the room driver, exactly these; no model key is among them):',
    '   ANTHROPIC_BASE_URL=http://af-egress:3128      the egress gate on the room\'s internal network; it relays to the host credential proxy',
    '   ANTHROPIC_AUTH_TOKEN=<64 hex>                  the session token: sent as "Authorization: Bearer <token>"; the proxy removes it and adds the real key (x-api-key) upstream',
    '   HTTPS_PROXY / HTTP_PROXY (and lower case)=http://af:<token>@af-egress:3128   NO_PROXY / no_proxy=af-egress',
    '   ARCFACTORY_ROOM_ROLE=builder   ARCFACTORY_TASK_ID=<invocation id>   TMPDIR=/tmp',
    '   UNVERIFIED (the Gate 0 question): whether a real claude binary uses ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN this way, only calls the allowed routes, and works when its other endpoints (telemetry, login, update checks) are refused. Nothing here claims it works. The measured path is a stand-in node process that posts to the base URL with the token.',
    '',
    'What it does not cover:',
    ...ROOMS_DOES_NOT_COVER.map((x) => `   - ${x}`),
    '',
    'Crash cleanup: every room, gate and network carries the label ' + `${RUNNER_LABEL.key}=${RUNNER_LABEL.value}. If a run was killed, remove what it left with (nothing may be running: it removes every rooms-profile room):`,
    `   node ${launcher} --sweep`,
    '',
    'Warnings:',
    ...(profile.warnings.length === 0 ? ['   none beyond the limits above'] : profile.warnings.map((w) => `   - ${w}`)),
    `   - Digest of this block: ${profile.digest}`,
  ];
  if (i.wroteTo !== undefined) L.push('', `Wrote: ${i.wroteTo}`);
  return `${L.join('\n')}\n`;
}
