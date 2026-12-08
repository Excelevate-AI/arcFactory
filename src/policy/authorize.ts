export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  paths?: string[];
  dataSources?: string[];
  network?: string[];
}

export interface ToolGrant {
  allowedTools: string[];
  allowedPaths: string[];
  allowedData: string[];
  allowedHosts: string[];
  forbiddenPaths?: string[];
  /** Controller-private locations (run-log state dir, local policy). Never reachable by a role. */
  privatePaths?: string[];
}

export interface Authorization {
  allowed: boolean;
  violations: string[];
}

interface ParsedPath { root: string; segs: string[] }

/**
 * Lexical normalisation: both slash styles, `.`/`..`, Windows trailing dots/spaces and NTFS
 * alternate-data-stream suffixes. Returns null when a relative path climbs above its root.
 */
function parsePath(raw: string): ParsedPath | null {
  let s = raw.replace(/\\/g, '/');
  let root = '';
  const drive = /^([a-zA-Z]):/.exec(s);
  if (drive) {
    s = s.slice(2);
    root = `${drive[1]!.toLowerCase()}:${s.startsWith('/') ? '/' : ''}`;
  } else if (s.startsWith('//')) root = '//';
  else if (s === '~' || s.startsWith('~/')) { root = '~/'; s = s.slice(1); }
  else if (s.startsWith('/')) root = '/';

  const segs: string[] = [];
  for (const part of s.split('/')) {
    let seg = part.split(':')[0]!.replace(/ +$/, '');
    if (seg !== '.' && seg !== '..') seg = seg.replace(/[. ]+$/, '');
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segs.length > 0) segs.pop();
      else if (root === '') return null;
      continue;
    }
    segs.push(seg);
  }
  return { root, segs };
}

function segGlob(pattern: string): RegExp {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${re}$`);
}

function matchSegs(entry: string[], path: string[]): boolean {
  if (entry.length === 0) return path.length === 0;
  const [head, ...rest] = entry as [string, ...string[]];
  if (head === '**') {
    for (let i = 0; i <= path.length; i++) if (matchSegs(rest, path.slice(i))) return true;
    return false;
  }
  return path.length > 0 && segGlob(head).test(path[0]!) && matchSegs(rest, path.slice(1));
}

/** A plain entry is a directory/file prefix; an entry with `*` or `?` must match the whole path. */
function covers(entry: ParsedPath, path: ParsedPath, ignoreCase: boolean): boolean {
  const fold = (x: string) => (ignoreCase ? x.toLowerCase() : x);
  if (fold(entry.root) !== fold(path.root)) return false;
  const e = entry.segs.map(fold);
  const p = path.segs.map(fold);
  if (e.some((x) => /[*?]/.test(x))) return matchSegs(e, p);
  return e.length <= p.length && e.every((x, i) => x === p[i]);
}

const FORBIDDEN_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.git', 'secret', 'secrets']);
const FORBIDDEN_FILES = new Set(['.netrc', '.git-credentials', '.npmrc', '.pypirc', 'credentials', 'credentials.json']);

function builtInForbidden(path: ParsedPath): string | null {
  for (const seg of path.segs.map((x) => x.toLowerCase())) {
    if (/^\.env(\..*)?$/.test(seg)) return 'environment file';
    if (FORBIDDEN_DIRS.has(seg)) return `${seg} location`;
    if (FORBIDDEN_FILES.has(seg)) return 'credential file';
    if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(seg) || /\.(pem|p12|pfx|key)$/.test(seg)) return 'private key';
  }
  return null;
}

const OPAQUE_FORBIDDEN = new RegExp(
  '(^|[^\\w.-])(' + [
    '\\.env(\\.[\\w.-]*)?', '\\.ssh', '\\.aws', '\\.gnupg', '\\.netrc', '\\.git-credentials', '\\.npmrc', '\\.pypirc',
    '\\.git(?=/|\\s|$|["\'`])', 'id_(rsa|ed25519|ecdsa|dsa)\\w*', '[\\w.-]+\\.(pem|p12|pfx)',
  ].join('|') + ')(?![\\w-])', 'i',
);

/** Arguments that are executed rather than stored: scanned for forbidden locations. File content is not. */
const COMMAND_ARG_KEYS = new Set(['command', 'cmd', 'script', 'args', 'argv', 'commandline', 'shell', 'run', 'exec']);

const PATH_ARG_KEYS = new Set(['path', 'paths', 'file', 'files', 'file_path', 'filepath', 'cwd', 'dir', 'directory', 'destination', 'dest', 'notebook_path', 'filename']);

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
  return out;
}

function hostOf(input: string): string | null {
  const s = input.trim().toLowerCase();
  if (s.includes('://')) {
    try { return new URL(s).hostname; } catch { return null; }
  }
  const authority = s.split(/[/?#]/)[0]!;
  const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d+$/, '');
  return host === '' ? null : host;
}

function hostAllowed(host: string, allowed: string[]): boolean {
  return allowed.some((entry) => {
    const e = hostOf(entry);
    if (!e) return false;
    if (e.startsWith('*.')) return host.endsWith(e.slice(1)) && host.length > e.length - 1;
    return host === e;
  });
}

/** Deny by default. Pure: depends only on the call and the grant, never on any text the model read. */
export function authorizeToolCall(call: ToolCall, grant: ToolGrant): Authorization {
  const violations: string[] = [];

  if (!call.tool || !grant.allowedTools.includes(call.tool)) violations.push(`tool not granted: ${call.tool || '(none)'}`);

  const forbidden = [...(grant.privatePaths ?? []), ...(grant.forbiddenPaths ?? [])]
    .map(parsePath).filter((x): x is ParsedPath => x !== null);
  const allowed = grant.allowedPaths.map(parsePath).filter((x): x is ParsedPath => x !== null);

  const declared = [...(call.paths ?? [])];
  for (const [key, value] of Object.entries(call.args)) {
    if (PATH_ARG_KEYS.has(key.toLowerCase())) declared.push(...strings(value));
  }
  for (const raw of declared) {
    const path = raw.includes('\0') ? null : parsePath(raw);
    if (!path) { violations.push(`path escapes its root or is malformed: ${JSON.stringify(raw)}`); continue; }
    const builtIn = builtInForbidden(path);
    if (builtIn) { violations.push(`forbidden path (${builtIn}): ${raw}`); continue; }
    if (forbidden.some((f) => covers(f, path, true))) { violations.push(`forbidden path (controller-private or policy-forbidden): ${raw}`); continue; }
    if (!allowed.some((a) => covers(a, path, false))) violations.push(`path not granted: ${raw}`);
  }

  const privateText = (grant.privatePaths ?? []).map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  for (const [key, value] of Object.entries(call.args)) {
    if (!COMMAND_ARG_KEYS.has(key.toLowerCase())) continue;
    for (const text of strings(value)) {
      const flat = text.replace(/\\/g, '/');
      if (OPAQUE_FORBIDDEN.test(flat) || privateText.some((p) => flat.toLowerCase().includes(p))) {
        violations.push(`argument "${key}" references a forbidden location`);
        break;
      }
    }
  }

  for (const d of call.dataSources ?? []) if (!grant.allowedData.includes(d)) violations.push(`data source not granted: ${d}`);

  for (const n of call.network ?? []) {
    const host = hostOf(n);
    if (!host) violations.push(`network destination unparseable: ${n}`);
    else if (!hostAllowed(host, grant.allowedHosts)) violations.push(`host not granted: ${host}`);
  }

  return { allowed: violations.length === 0, violations };
}
