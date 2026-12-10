// Adapted from VeriFact (MIT, same author). See NOTICE.
import { RoomError } from '../rooms/errors.ts';
import { buildTar, parseTar } from '../rooms/tar.ts';
import type { TarEntry, TarInput } from '../rooms/tar.ts';
import type { RoomCreateOptions, RoomDriver, RoomHandle, RoomLimits } from '../rooms/types.ts';
import { ROOM_UID, ROOM_USER, ROOM_WORKDIR } from './rooms-config.ts';

/** A file that crosses the room boundary: a relative POSIX path, its mode (0o755 or 0o644) and its bytes. */
export interface RoomFile { path: string; mode: number; data: Buffer }

export interface AttemptDriver extends RoomDriver {
  copyInTar(handle: RoomHandle, tar: Buffer, roomDest: string): Promise<void>;
  copyOutTar(handle: RoomHandle, roomSrc: string, maxBytes: number): Promise<Buffer>;
}

export interface AttemptProxy {
  readonly port: number;
  issueToken(role: 'builder', opts?: { ttlMs?: number }): string;
  revokeToken(token: string): void;
}

export const MAX_WORKSPACE_KB = 256 * 1024;

export interface AttemptInput {
  driver: AttemptDriver;
  proxy: AttemptProxy;
  image: string;
  files: readonly RoomFile[];
  command: readonly string[];
  /** What the command reads on stdin (the launcher's envelope). */
  input: string;
  timeoutMs: number;
  tokenTtlMs: number;
  limits?: RoomLimits;
  env?: Record<string, string>;
  /** Copy `/workspace` out after a command that exited 0 (and, when a function, only if it says so about the command's stdout). */
  collect: boolean | ((stdout: string) => boolean);
  signal?: AbortSignal;
  /** Called once with the token the room was given, so a caller can scrub it from anything it prints. */
  onToken?: (token: string) => void;
  /** Called when the room exists (and again never), for tests and cleanup bookkeeping. */
  onRoom?: (handle: RoomHandle) => void;
}

export type AttemptOutcome =
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'exited'; exitCode: number | null; stdout: string; stderr: string; files: RoomFile[] | null; collectError: string | null };

export interface AttemptResult { outcome: AttemptOutcome; cleanupError: string | null }

/**
 * One attempt in a fresh room: the files go in as one tar, the command runs with model egress through the credential proxy only (the room holds a
 * session token and never the key), every process of its user is killed, and the workspace leaves as a byte stream that is parsed in memory before
 * anything touches the host. The token is revoked and the room destroyed in a `finally`, whatever happened; a failed teardown is reported in
 * `cleanupError` (and the caller sweeps by label), never swallowed.
 */
export async function runRoomAttempt(o: AttemptInput): Promise<AttemptResult> {
  const token = o.proxy.issueToken('builder', { ttlMs: o.tokenTtlMs });
  o.onToken?.(token);
  let room: RoomHandle | undefined;
  let failure: unknown;
  let outcome: AttemptOutcome | undefined;
  const onAbort = (): void => { if (room) void o.driver.destroy(room).catch(() => undefined); };
  o.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const create: RoomCreateOptions = { role: 'builder', image: o.image, egress: { proxyPort: o.proxy.port, token }, ...(o.limits ? { limits: o.limits } : {}), ...(o.env ? { env: o.env } : {}) };
    room = await o.driver.create(create);
    o.onRoom?.(room);
    if (o.signal?.aborted) outcome = { kind: 'cancelled' };
    else {
      await o.driver.copyInTar(room, workspaceTar(o.files), '/');
      const r = await o.driver.run(room, [...o.command], { user: ROOM_USER, workdir: ROOM_WORKDIR, input: o.input, timeoutMs: o.timeoutMs, tmpdir: '/tmp', maxOutputBytes: 16 * 1024 * 1024 });
      if (o.signal?.aborted) outcome = { kind: 'cancelled' };
      else if (r.timedOut) outcome = { kind: 'timeout' };
      else {
        let files: RoomFile[] | null = null;
        let collectError: string | null = null;
        if (r.exitCode === 0 && (typeof o.collect === 'function' ? o.collect(r.stdout) : o.collect)) {
          try { files = await collectWorkspace(o.driver, room); } catch (e) { collectError = (e as Error).message; }
        }
        outcome = { kind: 'exited', exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, files, collectError };
      }
    }
  } catch (e) {
    failure = e;
  }
  o.signal?.removeEventListener('abort', onAbort);
  const cleanupError = await teardown(o, room, token);
  if (failure !== undefined) {
    if (cleanupError !== null && failure instanceof Error) failure.message = `${failure.message} (and: ${cleanupError})`;
    throw failure;
  }
  return { outcome: outcome!, cleanupError };
}

/** Revokes the token and destroys the room, in that order, each even if the other fails. Returns the failure text, or null. */
async function teardown(o: AttemptInput, room: RoomHandle | undefined, token: string): Promise<string | null> {
  const errors: string[] = [];
  try { o.proxy.revokeToken(token); } catch (e) { errors.push(`token revoke failed: ${(e as Error).message}`); }
  if (room) {
    try { await o.driver.destroy(room); } catch (e) { errors.push((e as Error).message); }
  }
  return errors.length === 0 ? null : errors.join('; ');
}

async function collectWorkspace(driver: AttemptDriver, room: RoomHandle): Promise<RoomFile[]> {
  // The command may have left background processes: stop every process of the room user before the workspace is read.
  await driver.run(room, ['sh', '-c', 'kill -9 -1 2>/dev/null; true'], { user: ROOM_USER, timeoutMs: 30_000, keepOnTimeout: true });
  const size = await driver.run(room, ['sh', '-c', `du -sk ${ROOM_WORKDIR}`], { timeoutMs: 60_000 });
  const kb = Number.parseInt(size.stdout, 10);
  if (size.exitCode !== 0 || !Number.isSafeInteger(kb)) throw new RoomError('could not measure the room workspace');
  if (kb > MAX_WORKSPACE_KB) throw new RoomError(`the room workspace is too large (${Math.round(kb / 1024)} MB; the limit is ${Math.round(MAX_WORKSPACE_KB / 1024)} MB)`);
  const tar = await driver.copyOutTar(room, ROOM_WORKDIR, 2 * MAX_WORKSPACE_KB * 1024);
  return workspaceFiles(parseTar(tar));
}

/** `/workspace` owned by the room user, with the committed modes. Directories are made for every parent. */
export function workspaceTar(files: readonly RoomFile[]): Buffer {
  const dirs = new Set<string>(['workspace']);
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(`workspace/${parts.slice(0, i).join('/')}`);
  }
  const items: TarInput[] = [
    ...[...dirs].map((path): TarInput => ({ path, type: 'dir', mode: 0o755, uid: ROOM_UID })),
    ...files.map((f): TarInput => ({ path: `workspace/${f.path}`, type: 'file', mode: f.mode, uid: ROOM_UID, data: f.data })),
  ];
  return buildTar(items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
}

/** Regular files under `workspace/` only. A link, a special file or an unsafe name has already thrown in `parseTar`; anything outside `workspace/` throws here. */
export function workspaceFiles(entries: (TarEntry & { data: Buffer })[]): RoomFile[] {
  const files: RoomFile[] = [];
  for (const e of entries) {
    if (e.path === 'workspace') continue;
    if (!e.path.startsWith('workspace/')) throw new RoomError(`the room workspace holds an entry outside /workspace: ${JSON.stringify(e.path)}`);
    if (e.type === 'file') files.push({ path: e.path.slice('workspace/'.length), mode: (e.mode & 0o111) !== 0 ? 0o755 : 0o644, data: Buffer.from(e.data) });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}
