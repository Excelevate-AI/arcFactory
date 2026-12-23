import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cleanText } from '../../adopt/safe.ts';
import { buildDockerProfile, buildRoomsProfile, closureDigest, DEFAULTS, profileSources, renderDockerfile, renderProfileText, renderRoomsDockerfile, renderRoomsText, ROOMS_DEFAULTS, roomsProfileSources } from '../../runner-profile/index.ts';
import { isPinnedImage } from '../../runner-profile/rooms-config.ts';
import { localImageId } from '../../runner-profile/rooms-images.ts';
import type { RoomsRoute } from '../../runner-profile/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory runner-profile docker [--image <ref>] [--uid <n>] [--memory <size>] [--pids <n>] [--cpus <n>] [--max-seconds <n>] [--egress-network <name>]',
  '                                        [--base-image <ref>] [--container-command <json array>] [--json] [--write <dir>]',
  '',
  'Prints the reference Linux container profile for the maker runner: the exact "runner" block for .arcfactory/project.json, a Dockerfile, and what it does and',
  'does not cover (docs/ISOLATION.md). It makes no model call and no network call, never runs docker, installs nothing, and writes NOTHING unless you pass',
  '--write <dir>, which writes exactly five files there (Dockerfile, probe-maker.ts, container-runner.ts, package.json, runner.json) and refuses to overwrite a different one.',
  'The block starts a launcher (node container-runner.ts), not docker: arcFactory starts a runner with the repository as its working directory and the',
  'Invocation on stdin, and the maker workspace is a new directory per attempt that only the brief names. The launcher mounts only that workspace.',
  'Defaults: network none, non-root uid 10001, all capabilities dropped, no-new-privileges, read-only root file system, 2g memory, 256 processes, 1800 s hard deadline.',
  '--egress-network <name> joins an owner-created Docker network instead of --network none. That variant is UNMEASURED: boundary-check cannot tell a restricted network from an open one.',
  'The profile is a measurement target, not a boundary guarantee; run "arcfactory boundary-check" on it. Gate 4 is not met by any of this.',
  'Exit 0: printed (and written, with --write). Exit 1: a file in the way, or the write failed. Exit 3: usage mistake.',
  '',
  'usage: arcfactory runner-profile rooms --price-input-usd-per-mtok <n> --price-output-usd-per-mtok <n> [--key-env <NAME>] [--spend-cap-usd <n>] [--image <ref>] [--gate-image <ref>]',
  '                                       [--resolve-images]',
  '                                       [--route <METHOD:/path[:billable]>]... [--model <name>]... [--upstream-url <origin>] [--proxy-listen-host <docker-bridge|ip>] [--max-seconds <n>]',
  '                                       [--memory <size>] [--pids <n>] [--cpus <n>] [--base-image <ref>] [--container-command <json array>] [--json] [--write <dir>]',
  '',
  'Prints the rooms profile: a runner block whose launcher starts one hardened room per invocation with NO model key inside it. The key stays in the host environment variable',
  'named by --key-env (default ANTHROPIC_API_KEY; the launcher refuses to run when it is unset, and nothing writes or prints it). The host credential proxy holds it, issues the room',
  'one short-lived session token, adds the key to allowed routes only and enforces --spend-cap-usd (per launcher invocation, metered with the two prices you state). The room has',
  'no host mount, copies the pinned head in after a secret scan, and reaches only the proxy through an egress gate; the result comes back by docker cp, is validated, and is',
  'committed on the host. Same rules as docker: nothing is run or written without --write <dir> (which writes Dockerfile, probe-maker.ts and runner.json). Not a boundary',
  'guarantee; run "arcfactory boundary-check" on it. Whether a real claude binary works with the session-token variables is UNVERIFIED (Gate 0). Gate 4 is not met.',
].join('\n');

const OPTIONS = {
  image: { type: 'string' }, uid: { type: 'string' }, memory: { type: 'string' }, pids: { type: 'string' }, cpus: { type: 'string' }, 'max-seconds': { type: 'string' },
  'egress-network': { type: 'string' }, 'base-image': { type: 'string' }, 'container-command': { type: 'string' }, json: { type: 'boolean' }, write: { type: 'string' },
  'gate-image': { type: 'string' }, 'resolve-images': { type: 'boolean' }, 'key-env': { type: 'string' }, 'spend-cap-usd': { type: 'string' }, 'price-input-usd-per-mtok': { type: 'string' }, 'price-output-usd-per-mtok': { type: 'string' },
  route: { type: 'string', multiple: true }, model: { type: 'string', multiple: true }, 'upstream-url': { type: 'string' }, 'proxy-listen-host': { type: 'string' },
} as const;
const DOCKER_ONLY = ['uid', 'egress-network'] as const;
const ROOMS_ONLY = ['gate-image', 'resolve-images', 'key-env', 'spend-cap-usd', 'price-input-usd-per-mtok', 'price-output-usd-per-mtok', 'route', 'model', 'upstream-url', 'proxy-listen-host'] as const;
const NUMBER = /^\d{1,7}(?:\.\d{1,6})?$/;



export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage, true);
  if (typeof p === 'number') return p;
  const v = p.values;
  if (p.positionals.length === 0) return usageError(io, 'runner-profile needs a profile name: docker or rooms', usage);
  if (p.positionals.length !== 1 || (p.positionals[0] !== 'docker' && p.positionals[0] !== 'rooms')) return usageError(io, `unknown runner profile "${cleanText(p.positionals.join(' '))}" (the profiles are: docker, rooms)`, usage);
  if (p.positionals[0] === 'rooms') return runRooms(p, io);
  for (const o of ROOMS_ONLY) if (v[o] !== undefined) return usageError(io, `--${o} belongs to the rooms profile, not docker`, usage);
  const uid = whole(v.uid);
  const pids = whole(v.pids);
  const maxSeconds = whole(v['max-seconds']);
  if (uid === null) return usageError(io, '--uid must be a whole number', usage);
  if (pids === null) return usageError(io, '--pids must be a whole number', usage);
  if (maxSeconds === null) return usageError(io, '--max-seconds must be a whole number', usage);
  let containerCommand: string[] | undefined;
  if (v['container-command'] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(v['container-command']);
      if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((x) => typeof x !== 'string')) throw new Error('not a non-empty array of strings');
      containerCommand = parsed as string[];
    } catch { return usageError(io, '--container-command must be a JSON array of strings, e.g. \'["node","/opt/app/run.js"]\'', usage); }
  }
  const dir = v.write === undefined ? undefined : resolve(io.cwd, v.write);
  if (v.write !== undefined && v.write === '') return usageError(io, '--write needs a directory', usage);

  const src = profileSources();
  const launcherPath = dir === undefined ? src.launcherPath : join(dir, 'container-runner.ts');
  const built = buildDockerProfile({
    launcherPath,
    ...(v.image !== undefined ? { image: v.image } : {}), ...(uid !== undefined ? { uid } : {}), ...(v.memory !== undefined ? { memory: v.memory } : {}),
    ...(pids !== undefined ? { pids } : {}), ...(v.cpus !== undefined ? { cpus: v.cpus } : {}), ...(maxSeconds !== undefined ? { maxSeconds } : {}),
    ...(v['egress-network'] !== undefined ? { egressNetwork: v['egress-network'] } : {}), ...(containerCommand ? { containerCommand } : {}),
  });
  if (!built.ok) return usageError(io, built.errors.map(cleanText).join('; '), usage);
  const profile = built.value;
  const dockerfile = renderDockerfile({ ...(v['base-image'] !== undefined ? { baseImage: v['base-image'] } : {}), uid: uid ?? DEFAULTS.uid });
  const runnerJson = `${JSON.stringify({ runner: profile.runner }, null, 2)}\n`;
  const files: Array<{ name: string; text: string }> = [
    { name: 'Dockerfile', text: dockerfile }, { name: 'probe-maker.ts', text: src.standIn }, { name: 'container-runner.ts', text: src.launcher },
    { name: 'package.json', text: `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n` }, { name: 'runner.json', text: runnerJson },
  ];

  let wrote: string | undefined;
  if (dir !== undefined) {
    const clash = files.filter((f) => { const at = join(dir, f.name); return existsSync(at) && readFileSync(at, 'utf8') !== f.text; });
    if (clash.length > 0) {
      return reportFailure(io, { error: `${clash.map((c) => c.name).join(', ')} already exist${clash.length === 1 ? 's' : ''} in ${dir} with different content; nothing was written`, stage: 'runner-profile', workChanged: 'no', next: 'Choose an empty directory with --write <dir>, or move the existing files aside yourself.' });
    }
    try {
      mkdirSync(dir, { recursive: true });
      for (const f of files) writeFileSync(join(dir, f.name), f.text);
    } catch (e) {
      return reportFailure(io, { error: `could not write the profile files to ${dir}: ${(e as Error).message}`, stage: 'runner-profile', workChanged: 'unknown', next: 'Choose a writable directory with --write <dir>, then run the command again.' });
    }
    wrote = `${files.map((f) => f.name).join(', ')} in ${dir}`;
  }

  if (v.json === true) {
    io.stdout.write(`${JSON.stringify({ schemaVersion: 1, profile: 'docker', boundaryGuarantee: false, gate4Met: false, runner: profile.runner, digest: profile.digest, network: profile.network, warnings: profile.warnings, dockerfile, wrote: wrote ?? null }, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(renderProfileText({ profile, dockerfile, image: v.image ?? DEFAULTS.image, platform: io.platform, ...(wrote !== undefined ? { wroteTo: wrote } : {}) }));
  return 0;
}

function whole(s: string | undefined): number | undefined | null { return s === undefined ? undefined : /^\d{1,9}$/.test(s) ? Number(s) : null; }

async function runRooms(p: { values: Record<string, unknown>; positionals: string[] }, io: Io): Promise<number> {
  const v = p.values as Record<string, string | boolean | string[] | undefined>;
  const str = (k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
  for (const o of DOCKER_ONLY) if (v[o] !== undefined) return usageError(io, `--${o} belongs to the docker profile, not rooms`, usage);
  const pids = whole(str('pids'));
  const maxSeconds = whole(str('max-seconds'));
  if (pids === null) return usageError(io, '--pids must be a whole number', usage);
  if (maxSeconds === null) return usageError(io, '--max-seconds must be a whole number', usage);
  const money = (k: string): number | undefined | null => { const t = str(k); return t === undefined ? undefined : NUMBER.test(t) ? Number(t) : null; };
  const cap = money('spend-cap-usd');
  const pin = money('price-input-usd-per-mtok');
  const pout = money('price-output-usd-per-mtok');
  if (cap === null) return usageError(io, '--spend-cap-usd must be a number such as 5', usage);
  if (pin === null) return usageError(io, '--price-input-usd-per-mtok must be a number', usage);
  if (pout === null) return usageError(io, '--price-output-usd-per-mtok must be a number', usage);
  const models = (Array.isArray(v['model']) ? v['model'] : []) as string[];
  const routes: RoomsRoute[] = [];
  for (const r of (Array.isArray(v['route']) ? v['route'] : []) as string[]) {
    const m = /^(POST|GET):(\/[A-Za-z0-9_./-]*)(:billable)?$/.exec(r);
    if (!m) return usageError(io, `--route ${cleanText(r)} must look like POST:/v1/messages or POST:/v1/messages:billable`, usage);
    routes.push({ method: m[1] as 'POST' | 'GET', path: m[2]!, billable: m[3] !== undefined });
  }
  let upstream: { protocol: 'https:' | 'http:'; host: string; port: number } | undefined;
  if (str('upstream-url') !== undefined) {
    let u: URL;
    try { u = new URL(str('upstream-url')!); } catch { return usageError(io, '--upstream-url is not a URL', usage); }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.pathname !== '/' || u.search !== '' || u.username !== '') return usageError(io, '--upstream-url must be an origin only (http: for a loopback host, otherwise https:)', usage);
    upstream = { protocol: u.protocol, host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port === '' ? (u.protocol === 'https:' ? 443 : 80) : Number(u.port) };
  }
  let containerCommand: string[] | undefined;
  if (str('container-command') !== undefined) {
    try {
      const parsed: unknown = JSON.parse(str('container-command')!);
      if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((x) => typeof x !== 'string')) throw new Error('not a non-empty array of strings');
      containerCommand = parsed as string[];
    } catch { return usageError(io, '--container-command must be a JSON array of strings, e.g. \'["node","/opt/app/run.js"]\'', usage); }
  }
  if (str('write') === '') return usageError(io, '--write needs a directory', usage);
  const dir = str('write') === undefined ? undefined : resolve(io.cwd, str('write')!);

  const src = roomsProfileSources();
  let closure: string;
  try { closure = closureDigest(src.launcherPath); } catch (e) { return reportFailure(io, { error: `the launcher's source could not be pinned: ${(e as Error).message}`, stage: 'runner-profile', workChanged: 'no', next: 'Check that this arcFactory checkout is complete, then run the command again.' }); }
  // --resolve-images: ask the local docker for the id of each image that is only a tag, so the block names the content (review #3, L4). Read-only, never pulls.
  let image = str('image');
  let gateImage = str('gate-image');
  const resolved: string[] = [];
  if (v['resolve-images'] === true) {
    const lookup = io.localImageId ?? ((ref: string) => localImageId(ref));
    for (const [flag, ref] of [['--image', image ?? ROOMS_DEFAULTS.image], ['--gate-image', gateImage ?? ROOMS_DEFAULTS.gateImage]] as const) {
      if (isPinnedImage(ref)) continue;
      const id = await lookup(ref);
      if (id === null) return reportFailure(io, { error: `could not resolve ${cleanText(ref)} to an image id: it is not present locally or docker did not answer`, stage: 'runner-profile', workChanged: 'no', next: `Build or load the image first (nothing here pulls), then run the command again; or pass ${flag} sha256:<id> yourself.` });
      resolved.push(`${ref} -> ${id}`);
      if (flag === '--image') image = id; else gateImage = id;
    }
  }
  const built = buildRoomsProfile({
    launcherPath: src.launcherPath, closure, platform: io.platform,
    ...(image !== undefined ? { image } : {}), ...(gateImage !== undefined ? { gateImage } : {}),
    ...(str('key-env') !== undefined ? { keyEnv: str('key-env')! } : {}), ...(cap !== undefined ? { spendCapUsd: cap } : {}),
    ...(pin !== undefined ? { priceInputUsdPerMTok: pin } : {}), ...(pout !== undefined ? { priceOutputUsdPerMTok: pout } : {}),
    ...(routes.length > 0 ? { routes } : {}), ...(models.length > 0 ? { models } : {}), ...(upstream ? { upstream } : {}), ...(str('proxy-listen-host') !== undefined ? { listenHost: str('proxy-listen-host')! } : {}),
    ...(maxSeconds !== undefined ? { maxSeconds } : {}), ...(str('memory') !== undefined ? { memory: str('memory')! } : {}), ...(pids !== undefined ? { pids } : {}),
    ...(str('cpus') !== undefined ? { cpus: str('cpus')! } : {}), ...(containerCommand ? { containerCommand } : {}),
  });
  if (!built.ok) return usageError(io, built.errors.map(cleanText).join('; '), usage);
  const profile = built.value;
  const dockerfile = renderRoomsDockerfile({ ...(str('base-image') !== undefined ? { baseImage: str('base-image')! } : { baseImage: ROOMS_DEFAULTS.baseImage }) });
  const files: Array<{ name: string; text: string }> = [
    { name: 'Dockerfile', text: dockerfile }, { name: 'probe-maker.ts', text: src.standIn }, { name: 'runner.json', text: `${JSON.stringify({ runner: profile.runner }, null, 2)}\n` },
  ];
  let wrote: string | undefined;
  if (dir !== undefined) {
    const clash = files.filter((f) => { const at = join(dir, f.name); return existsSync(at) && readFileSync(at, 'utf8') !== f.text; });
    if (clash.length > 0) {
      return reportFailure(io, { error: `${clash.map((c) => c.name).join(', ')} already exist${clash.length === 1 ? 's' : ''} in ${dir} with different content; nothing was written`, stage: 'runner-profile', workChanged: 'no', next: 'Choose an empty directory with --write <dir>, or move the existing files aside yourself.' });
    }
    try {
      mkdirSync(dir, { recursive: true });
      for (const f of files) writeFileSync(join(dir, f.name), f.text);
    } catch (e) {
      return reportFailure(io, { error: `could not write the profile files to ${dir}: ${(e as Error).message}`, stage: 'runner-profile', workChanged: 'unknown', next: 'Choose a writable directory with --write <dir>, then run the command again.' });
    }
    wrote = `${files.map((f) => f.name).join(', ')} in ${dir}`;
  }
  if (v['json'] === true) {
    io.stdout.write(`${JSON.stringify({ schemaVersion: 1, profile: 'rooms', boundaryGuarantee: false, gate4Met: false, keyEnv: profile.config.keyEnv, runner: profile.runner, digest: profile.digest, warnings: profile.warnings, dockerfile, wrote: wrote ?? null, ...(resolved.length > 0 ? { resolvedImages: resolved } : {}) }, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`${resolved.length > 0 ? `Pinned by id (read from your local docker, nothing pulled): ${resolved.join('; ')}\n\n` : ''}${renderRoomsText({ profile, dockerfile, ...(wrote !== undefined ? { wroteTo: wrote } : {}) })}`);
  return 0;
}
