// Adapted from VeriFact (MIT, same author). See NOTICE.
import { RoomError } from './errors.ts';

export const ROOM_ROLES = ['examiner', 'prep', 'builder', 'judge'] as const;
export type RoomRole = (typeof ROOM_ROLES)[number];

export interface RoomEgress {
  /** Port of the host credential proxy (see src/credproxy). */
  proxyPort: number;
  /** Short-lived per-room session token issued by the proxy. Never a real model key. */
  token: string;
}

export interface RoomLimits {
  /** `docker create --memory` value, for example `2g`. Swap is pinned to the same value. */
  memory?: string;
  pids?: number;
  /** `docker create --cpus` value, for example `2`. */
  cpus?: string;
}

export interface RoomCreateOptions {
  role: RoomRole;
  /** Image reference; it must already exist locally (a room start never pulls). */
  image: string;
  /** Extra env; every key must be on `ROOM_ENV_ALLOWLIST`. */
  env?: Record<string, string>;
  /** Omit for an offline room (`--network none`). Forbidden for `judge`. */
  egress?: RoomEgress;
  limits?: RoomLimits;
}

export interface RoomHandle {
  readonly id: string;
  readonly role: RoomRole;
  readonly kind: 'container';
  /** The room's internal network (rooms with egress only). */
  readonly network?: string;
  /** The egress relay container (rooms with egress only). */
  readonly gate?: string;
  destroyed: boolean;
}

export interface RoomRunOptions {
  timeoutMs: number;
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  input?: string;
  /** `TMPDIR` for this process: an absolute room path set by the caller, never by the room. */
  tmpdir?: string;
  /** Per stream: past this many bytes the run is cut off and `exitCode` is null. */
  maxOutputBytes?: number;
  /** Keep the room when the run times out (default: destroy it, because the exec'd process would outlive the client). */
  keepOnTimeout?: boolean;
}

export interface RoomExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** The five-method contract every isolation backend implements. */
export interface RoomDriver {
  readonly kind: 'container';
  create(opts: RoomCreateOptions): Promise<RoomHandle>;
  copyIn(handle: RoomHandle, hostPath: string, roomDest: string): Promise<void>;
  run(handle: RoomHandle, cmd: string[], opts: RoomRunOptions): Promise<RoomExecResult>;
  copyOut(handle: RoomHandle, roomSrc: string, hostDest: string): Promise<void>;
  destroy(handle: RoomHandle): Promise<void>;
}

/** The only caller-supplied env keys a room may receive. Proxy and credential variables are set by the driver alone. */
export const ROOM_ENV_ALLOWLIST: ReadonlySet<string> = new Set(['LANG', 'LC_ALL', 'TZ', 'CI', 'NODE_ENV', 'ARCFACTORY_TASK_ID', 'ARCFACTORY_ROOM_ROLE']);

export function validateRoomEnv(env: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!ROOM_ENV_ALLOWLIST.has(k)) throw new RoomError(`room env "${k}" is not allowlisted`);
    if (typeof v !== 'string' || /[\r\n\0]/.test(v) || v.length > 4096) throw new RoomError(`room env "${k}" has an invalid value`);
    out[k] = v;
  }
  return out;
}

export function assertLive(handle: RoomHandle): void {
  if (handle.destroyed) throw new RoomError(`room ${handle.id} is destroyed`);
}
