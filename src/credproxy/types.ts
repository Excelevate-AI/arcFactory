// Adapted from VeriFact (MIT, same author). See NOTICE.
import type { RoomRole } from '../rooms/types.ts';

/** The roles that can hold a session token. A judge room is offline and never gets one. */
export type ProxyRole = Exclude<RoomRole, 'judge'>;

export class CredProxyError extends Error {
  override readonly name = 'CredProxyError';
}

/** Hosts the proxy may reach on a room's behalf. */
export interface EgressAllowlist {
  /** Model API hosts. The default upstream (`api.anthropic.com`) must be listed here. */
  model: string[];
  /** Package registry hosts a `prep` room may open a CONNECT tunnel to. */
  packages: string[];
}

/** A route that may carry the host credential. Anything else is refused before a byte goes upstream. */
export interface AllowedRoute {
  method: 'POST' | 'GET';
  /** Exact path, without a query string. */
  path: string;
  /** A billable route is metered, and its calls count against the spend cap. */
  billable: boolean;
}

export interface CredentialProxyOptions {
  allowlist: EgressAllowlist;
  spendCapUsd: number;
  priceUsdPerMTok: { input: number; output: number };
  /** The host-side model credential, for example `{ header: 'x-api-key', value: <key> }`. It is never sent to a room and never logged. */
  credential: { header: string; value: string } | null;
  /** Default: `POST /v1/messages` (billable) and `POST /v1/messages/count_tokens`. */
  routes?: AllowedRoute[];
  /** The model API origin. Default `https://api.anthropic.com:443`. A host-trusted override (a local stand-in), which skips the allowlist and address guard. */
  upstream?: { protocol: 'https:' | 'http:'; host: string; port: number };
  listenHost?: string;
  /** DNS resolver for CONNECT targets and the default upstream; it returns every address. */
  lookup?: (host: string) => Promise<string[]>;
  /** Test seam: the address predicate (default `isForbiddenAddress`). */
  addressGuard?: (ip: string) => boolean;
  /** Ports CONNECT may reach (default `[443]`). */
  tunnelPorts?: number[];
  /** The model names a room may ask for. When given, a request naming any other model (or none) is refused with 403, because the single price pair would not describe it. Absent: not checked, and the cap stays an estimate (review #3, D5). */
  allowedModels?: string[];
  /** Largest request body the proxy will read (default 8 MiB). A larger one is refused with 413 before it joins the queue (review #3, L5). */
  maxRequestBytes?: number;
  /** How long a request body may take to arrive (default 60 s); slower is refused with 408 before it joins the queue. */
  requestBodyTimeoutMs?: number;
  /** Idle timeout per model call (default 600 s). Expiry closes the budget, because the call may have been billed. */
  upstreamTimeoutMs?: number;
  /** Lifetime of a session token when `issueToken` is not given one (default 1 hour). */
  defaultTokenTtlMs?: number;
  /** Test seam: the clock, in milliseconds (default `Date.now`). */
  now?: () => number;
}

export interface ProxyEvent {
  kind: 'allow' | 'deny';
  role: ProxyRole | 'unauthenticated';
  target: string;
  reason: string;
}

export interface CredentialProxy {
  readonly host: string;
  readonly port: number;
  readonly spentUsd: number;
  readonly capExceeded: boolean;
  /** Set when a call may have been billed but could not be metered: the first such cause. `capExceeded` is then true as well. */
  readonly unmetered: string | null;
  readonly usage: { requests: number; inputTokens: number; outputTokens: number };
  /** What the proxy allowed and refused. It never holds the credential or a token. */
  readonly events: readonly ProxyEvent[];
  /** A random 256-bit session token for one room, valid for `ttlMs` (default 1 hour). A judge room never gets one. */
  issueToken(role: RoomRole, opts?: { ttlMs?: number }): string;
  revokeToken(token: string): void;
  close(): Promise<void>;
}
