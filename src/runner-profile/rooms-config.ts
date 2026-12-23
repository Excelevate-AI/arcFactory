import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';

/**
 * The configuration of the rooms runner profile (docs/ISOLATION.md, "Rooms profile"): what the `runner` block's arguments say, how they are parsed
 * and refused, and the pin of the code the launcher imports. Imported by the generator, the launcher and `arcfactory doctor`. It makes no docker call
 * and reads no environment variable; it only parses text and hashes source files.
 */

export const ROOMS_LAUNCHER_FILE = 'rooms-runner.ts';
/** The unprivileged `node` user of the node images: a fixed uid inside the room. The room has no mount, so this uid owns nothing on the host. */
export const ROOM_USER = '1000:1000';
export const ROOM_UID = 1000;
export const ROOM_WORKDIR = '/workspace';
/** The header the host credential proxy puts the key in. */
export const KEY_HEADER = 'x-api-key';
/** Every room, gate and network this profile starts carries this label, so one command can remove what a killed launcher left. */
export const RUNNER_LABEL = { key: 'arcfactory.runner', value: 'rooms' } as const;
export const RUN_LABEL_KEY = 'arcfactory.rooms-run';

export const ROOMS_DEFAULTS = {
  image: 'arcfactory-rooms-maker:local', baseImage: 'node:22-bookworm', gateImage: 'node:22-alpine', keyEnv: 'ANTHROPIC_API_KEY', spendCapUsd: 5,
  maxSeconds: 1800, memory: '2g', pids: 256, cpus: '2', listenHost: 'docker-bridge',
} as const;

export interface RoomsRoute { method: 'POST' | 'GET'; path: string; billable: boolean }
export interface RoomsUpstream { protocol: 'https:' | 'http:'; host: string; port: number }

export interface RoomsConfig {
  image: string;
  gateImage: string;
  /** The NAME of the host environment variable that holds the model key. Never the key. */
  keyEnv: string;
  spendCapUsd: number;
  priceInputUsdPerMTok: number;
  priceOutputUsdPerMTok: number;
  /** Null: the proxy's defaults (`POST /v1/messages` billable, `POST /v1/messages/count_tokens`). */
  routes: RoomsRoute[] | null;
  /** The model names a room may ask for, each priced by the one price pair above. Null: not checked, and the spend cap is only an estimate (review #3, D5). */
  models: string[] | null;
  /** Null: https://api.anthropic.com. A set value is a host-trusted override (a local stand-in, a gateway) that skips the proxy's address guard. */
  upstream: RoomsUpstream | null;
  /** `docker-bridge` (resolved when the launcher starts), a loopback address, or a private IPv4 address. Never a wildcard. */
  listenHost: string;
  maxSeconds: number;
  memory: string;
  pids: number;
  cpus: string;
  /** SHA-256 over the source the launcher imports (see `closureDigest`). */
  closure: string;
  /** What runs in the room, as `docker exec`. */
  command: string[];
}

const IMAGE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/;
const PINNED_IMAGE = /^(?:sha256:[0-9a-f]{64}|[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64})$/;
/**
 * An image reference that names its content: a local image id (`sha256:<64 hex>`) or a repository digest (`name@sha256:<64 hex>`). A tag is not: it can be
 * rebuilt or repointed without changing the profile or the runner digest a boundary receipt is bound to (review #3, L4).
 */
export function isPinnedImage(ref: string): boolean { return PINNED_IMAGE.test(ref); }
const SIZE = /^[1-9]\d{0,8}[bkmg]$/i;
const CPUS = /^\d{1,3}(?:\.\d{1,2})?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MONEY = /^\d{1,7}(?:\.\d{1,6})?$/;
const ROUTE = /^(POST|GET):(\/[A-Za-z0-9_./-]*)(:billable)?$/;
const HEX64 = /^[0-9a-f]{64}$/;
const WHOLE = /^\d{1,9}$/;

/** A key shape the proxy can put in a header: printable ASCII, no space, 16 to 512 characters. */
export const KEY_SHAPE = /^[\x21-\x7e]{16,512}$/;

const VALUE_FLAGS = [
  '--image', '--gate-image', '--key-env', '--spend-cap-usd', '--price-input-usd-per-mtok', '--price-output-usd-per-mtok', '--route', '--model', '--upstream-url', '--proxy-listen-host',
  '--max-seconds', '--memory', '--pids', '--cpus', '--closure',
] as const;
const REPEATABLE = new Set<string>(['--route', '--model']);
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export type ParsedRooms = { ok: true; config: RoomsConfig } | { ok: false; problems: string[] };

/** True for an IPv4 literal in 127/8, 10/8, 172.16/12 or 192.168/16: an address a local bridge or loopback has. */
function isLocalIpv4(h: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  if ([a, b, c, d].some((x) => x > 255)) return false;
  if (a === 0 || (a === 127 && b === 0 && c === 0 && d === 0)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Why `host` is refused as a listen address for the credential proxy, or null when it is allowed. */
export function listenHostProblem(host: string): string | null {
  if (host === 'docker-bridge') return null;
  if (host === '0.0.0.0' || host === '::' || host === '' || host === '*') return `${JSON.stringify(host)} would expose the credential proxy on every interface`;
  if (isLocalIpv4(host)) return null;
  return `${JSON.stringify(host)} is not allowed (use docker-bridge, 127.0.0.1, or a private IPv4 address of this machine's bridge)`;
}

function parseUpstream(text: string): RoomsUpstream | string {
  let u: URL;
  try { u = new URL(text); } catch { return `--upstream-url ${JSON.stringify(text)} is not a URL`; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '--upstream-url must be http: or https:';
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '' || u.pathname !== '/') return '--upstream-url must be an origin only (scheme, host, port): no user, path, query or fragment';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol === 'http:' && !(host === '127.0.0.1' || host === 'localhost' || host === '::1')) return '--upstream-url may use http: only for a loopback host (a local stand-in); anything else must be https:';
  const port = u.port === '' ? (u.protocol === 'https:' ? 443 : 80) : Number(u.port);
  return { protocol: u.protocol, host, port };
}

/** The refusal reasons for one set of values, shared by the generator (before it prints) and the launcher (at every start). */
export function validateRoomsConfig(c: RoomsConfig): string[] {
  const p: string[] = [];
  if (!IMAGE.test(c.image)) p.push('image: must be a lower-case local image reference such as arcfactory-rooms-maker:local or sha256:<64 hex>');
  if (!IMAGE.test(c.gateImage)) p.push('gate-image: must be a lower-case local image reference such as node:22-alpine');
  if (!ENV_NAME.test(c.keyEnv)) p.push('key-env: must be the NAME of an environment variable (letters, digits, underscore), never the key itself');
  if (!Number.isFinite(c.spendCapUsd) || c.spendCapUsd <= 0 || c.spendCapUsd > 100_000) p.push('spend-cap-usd: must be a positive number (USD) of at most 100000');
  if (!Number.isFinite(c.priceInputUsdPerMTok) || c.priceInputUsdPerMTok <= 0 || c.priceInputUsdPerMTok > 1_000_000) p.push('price-input-usd-per-mtok: must be a positive number (USD per million input tokens)');
  if (!Number.isFinite(c.priceOutputUsdPerMTok) || c.priceOutputUsdPerMTok <= 0 || c.priceOutputUsdPerMTok > 1_000_000) p.push('price-output-usd-per-mtok: must be a positive number (USD per million output tokens)');
  if (c.routes !== null) {
    if (c.routes.length === 0) p.push('route: at least one route, or none to use the defaults');
    for (const r of c.routes) if (!/^\/[A-Za-z0-9_./-]*$/.test(r.path) || r.path.includes('..') || r.path.includes('//')) p.push(`route ${r.path}: must be an exact path of letters, digits and . _ / - (no query, no "..")`);
  }
  if (c.models !== null) {
    if (c.models.length === 0) p.push('model: at least one model name, or none to leave the model unchecked');
    for (const m of c.models) if (!MODEL.test(m)) p.push(`model ${JSON.stringify(m.slice(0, 40))}: must be a model name of letters, digits and . _ : -`);
  }
  const lh = listenHostProblem(c.listenHost);
  if (lh !== null) p.push(`proxy-listen-host: ${lh}`);
  if (!Number.isInteger(c.maxSeconds) || c.maxSeconds < 30 || c.maxSeconds > 86_400) p.push('max-seconds: must be a whole number from 30 to 86400');
  if (!SIZE.test(c.memory)) p.push('memory: must be a size such as 2g');
  if (!Number.isInteger(c.pids) || c.pids < 16 || c.pids > 100_000) p.push('pids: must be a whole number from 16 to 100000');
  if (!CPUS.test(c.cpus) || Number(c.cpus) <= 0) p.push('cpus: must be a positive number such as 2');
  if (!HEX64.test(c.closure)) p.push('closure: must be the 64-hex pin of the launcher source (the generator computes it)');
  if (c.command.length === 0 || c.command.some((x) => x === '' || /[\r\n\0]/.test(x))) p.push('container command: must be a non-empty list of non-empty strings');
  return p;
}

/** The launcher's arguments for `c`, in canonical order. Parsing them gives `c` back. */
export function renderRoomsArgs(c: RoomsConfig): string[] {
  const routes = (c.routes ?? []).flatMap((r) => ['--route', `${r.method}:${r.path}${r.billable ? ':billable' : ''}`]);
  const models = (c.models ?? []).flatMap((m) => ['--model', m]);
  const up = c.upstream === null ? [] : ['--upstream-url', `${c.upstream.protocol}//${c.upstream.host.includes(':') ? `[${c.upstream.host}]` : c.upstream.host}:${c.upstream.port}`];
  return [
    '--image', c.image, '--gate-image', c.gateImage, '--key-env', c.keyEnv, '--spend-cap-usd', String(c.spendCapUsd),
    '--price-input-usd-per-mtok', String(c.priceInputUsdPerMTok), '--price-output-usd-per-mtok', String(c.priceOutputUsdPerMTok),
    ...routes, ...models, ...up, '--proxy-listen-host', c.listenHost, '--max-seconds', String(c.maxSeconds), '--memory', c.memory, '--pids', String(c.pids), '--cpus', c.cpus,
    '--closure', c.closure, '--', ...c.command,
  ];
}

/**
 * Parses the launcher's arguments (everything after the launcher path). A strict allow-list: an unknown flag, a repeated flag, a missing flag or an unsafe
 * value is a problem, and nothing is guessed. The key is never an argument: `--key-env` names the variable that holds it.
 */
export function parseRoomsArgs(argv: readonly string[]): ParsedRooms {
  const problems: string[] = [];
  const seen: Record<string, string[]> = {};
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) {
      problems.push(a.startsWith('-') ? `option ${name} is not part of the rooms profile (refused: it could add a mount, a device, host networking, an environment passthrough or privilege)` : `unexpected argument ${JSON.stringify(a.slice(0, 40))}`);
      continue;
    }
    const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) { problems.push(`${name} needs a value`); break; }
    (seen[name] ??= []).push(value);
  }
  const command = argv[i] === '--' ? argv.slice(i + 1) : [];
  if (argv[i] !== '--') problems.push('the container command must follow "--"');
  const one = (name: string): string | undefined => {
    const v = seen[name] ?? [];
    if (v.length === 0) { problems.push(`${name} is required`); return undefined; }
    if (v.length > 1 && !REPEATABLE.has(name)) { problems.push(`${name} must be given once`); return undefined; }
    return v[0];
  };
  const num = (name: string, text: string | undefined, re: RegExp): number => {
    if (text === undefined) return Number.NaN;
    if (!re.test(text)) { problems.push(`${name} ${JSON.stringify(text.slice(0, 20))} is not a valid number`); return Number.NaN; }
    return Number(text);
  };
  const image = one('--image');
  const gateImage = one('--gate-image');
  const keyEnv = one('--key-env');
  const cap = num('--spend-cap-usd', one('--spend-cap-usd'), MONEY);
  const pin = num('--price-input-usd-per-mtok', one('--price-input-usd-per-mtok'), MONEY);
  const pout = num('--price-output-usd-per-mtok', one('--price-output-usd-per-mtok'), MONEY);
  const listenHost = one('--proxy-listen-host');
  const maxSeconds = num('--max-seconds', one('--max-seconds'), WHOLE);
  const memory = one('--memory');
  const pids = num('--pids', one('--pids'), WHOLE);
  const cpus = one('--cpus');
  const closure = one('--closure');

  let routes: RoomsRoute[] | null = null;
  const rawRoutes = seen['--route'];
  if (rawRoutes !== undefined) {
    routes = [];
    for (const r of rawRoutes) {
      const m = ROUTE.exec(r);
      if (!m) { problems.push(`--route ${JSON.stringify(r.slice(0, 60))} must look like POST:/v1/messages or POST:/v1/messages:billable`); continue; }
      routes.push({ method: m[1] as 'POST' | 'GET', path: m[2]!, billable: m[3] !== undefined });
    }
  }
  const models: string[] | null = seen['--model'] ?? null;
  let upstream: RoomsUpstream | null = null;
  const up = seen['--upstream-url'];
  if (up !== undefined) {
    if (up.length !== 1) problems.push('--upstream-url must be given once');
    else { const u = parseUpstream(up[0]!); if (typeof u === 'string') problems.push(u); else upstream = u; }
  }
  if (problems.length > 0 || image === undefined || gateImage === undefined || keyEnv === undefined || listenHost === undefined || memory === undefined || cpus === undefined || closure === undefined) {
    return { ok: false, problems: problems.length > 0 ? problems : ['incomplete arguments'] };
  }
  const config: RoomsConfig = {
    image, gateImage, keyEnv, spendCapUsd: cap, priceInputUsdPerMTok: pin, priceOutputUsdPerMTok: pout, routes, models, upstream, listenHost, maxSeconds, memory, pids, cpus, closure, command,
  };
  const refused = validateRoomsConfig(config);
  return refused.length > 0 ? { ok: false, problems: refused } : { ok: true, config };
}

export type RoomsRunnerReading =
  | { kind: 'other' }
  | { kind: 'rooms'; launcher: string; config: RoomsConfig }
  | { kind: 'invalid'; launcher: string; problems: string[] };

/** Whether a project's `runner` block is the rooms profile (its first argument is `rooms-runner.ts`) and, if so, what it says. */
export function readRoomsRunner(runner: { command: string; args: readonly string[] } | undefined): RoomsRunnerReading {
  if (runner === undefined || runner.args.length === 0) return { kind: 'other' };
  const launcher = runner.args[0]!;
  if (basename(launcher.replace(/\\/g, '/')) !== ROOMS_LAUNCHER_FILE) return { kind: 'other' };
  const parsed = parseRoomsArgs(runner.args.slice(1));
  return parsed.ok ? { kind: 'rooms', launcher, config: parsed.config } : { kind: 'invalid', launcher, problems: parsed.problems };
}

const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g;

/**
 * SHA-256 over the source of `entry` and of every module it imports by a relative path, transitively: each file's path relative to the entry's
 * directory and the SHA-256 of its text with line endings normalised (so a checkout with CRLF conversion pins the same code). The generator embeds
 * this in the runner block (`--closure`), the launcher recomputes it at every start and refuses on a mismatch, and the boundary receipt's runner digest
 * covers the block, so a receipt is bound to this code and not only to the launcher file. It does not cover `node` itself (the runner digest does),
 * docker, or the image.
 */
export function closureDigest(entry: string): string {
  const root = dirname(resolve(entry));
  const seen = new Map<string, string>();
  const todo = [resolve(entry)];
  while (todo.length > 0) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    let st;
    try { st = statSync(file); } catch { throw new Error(`the launcher imports ${file}, which does not exist`); }
    if (!st.isFile()) throw new Error(`the launcher imports ${file}, which is not a file`);
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    seen.set(file, createHash('sha256').update(text).digest('hex'));
    for (const m of text.matchAll(IMPORT)) {
      const spec = (m[1] ?? m[2])!;
      if (!spec.endsWith('.ts')) throw new Error(`${file} imports ${JSON.stringify(spec)}: a relative import must name its .ts file`);
      todo.push(resolve(dirname(file), spec));
    }
  }
  const lines = [...seen.entries()].map(([f, h]) => `${relative(root, f).split(sep).join('/')}\0${h}`).sort();
  return createHash('sha256').update(`arcfactory.rooms.closure/1\n${lines.join('\n')}\n`).digest('hex');
}
