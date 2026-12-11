// Adapted from VeriFact (MIT, same author). See NOTICE.
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { CredProxyError } from './types.ts';
import type { ProxyRole } from './types.ts';

const TOKEN_SHAPE = /^[0-9a-f]{64}$/;
export const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;
const MAX_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

interface Entry { role: ProxyRole; expiresAt: number }

/** Short-lived session tokens. Only a digest of each token is kept, and an expired token is refused and forgotten on its next use. */
export class TokenStore {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly guardOff: readonly ('revoke' | 'expiry')[];

  /** `guardOff` is an ATTACK-CONTROL SEAM: only `arcfactory attacks` passes it, for its control run, to show the guard is what stops the attack. No command, recipe or option reaches it; the default is the guard on. `revoke`: revoking does nothing. `expiry`: an expired token is still honoured. */
  constructor(now: () => number = Date.now, defaultTtlMs: number = DEFAULT_TOKEN_TTL_MS, guardOff: readonly ('revoke' | 'expiry')[] = []) {
    this.now = now;
    this.guardOff = guardOff;
    this.defaultTtlMs = defaultTtlMs;
  }

  issue(role: ProxyRole, ttlMs?: number): string {
    const ttl = ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TOKEN_TTL_MS) throw new CredProxyError(`a session token lives from 1 ms to 24 hours, not ${ttl} ms`);
    this.purge();
    const token = randomBytes(32).toString('hex');
    this.entries.set(digest(token), { role, expiresAt: this.now() + ttl });
    return token;
  }

  revoke(token: string): void {
    if (!this.guardOff.includes('revoke')) this.entries.delete(digest(token));
  }

  clear(): void {
    this.entries.clear();
  }

  /** The role of the first live token among the candidates, if any. */
  roleOf(candidates: readonly string[]): ProxyRole | undefined {
    for (const t of candidates) {
      if (!TOKEN_SHAPE.test(t)) continue;
      const key = digest(t);
      const e = this.entries.get(key);
      if (!e) continue;
      if (e.expiresAt <= this.now() && !this.guardOff.includes('expiry')) {
        this.entries.delete(key);
        continue;
      }
      return e.role;
    }
    return undefined;
  }

  private purge(): void {
    const t = this.now();
    for (const [k, e] of this.entries) if (e.expiresAt <= t) this.entries.delete(k);
  }
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Every token a room's client might have put in a header: Proxy-Authorization (Bearer or Basic), Authorization, x-api-key. */
export function candidateTokens(h: IncomingHttpHeaders): string[] {
  const out: string[] = [];
  const bearer = (v: string | undefined): string | undefined => /^Bearer\s+(\S+)$/i.exec(v ?? '')?.[1];
  const pa = h['proxy-authorization'];
  const b = bearer(pa);
  if (b) out.push(b);
  const basic = /^Basic\s+(\S+)$/i.exec(pa ?? '')?.[1];
  if (basic) {
    const decoded = Buffer.from(basic, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i >= 0) out.push(decoded.slice(i + 1));
  }
  const a = bearer(h.authorization);
  if (a) out.push(a);
  const k = h['x-api-key'];
  if (typeof k === 'string') out.push(k);
  return out;
}
