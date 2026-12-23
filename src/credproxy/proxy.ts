// Adapted from VeriFact (MIT, same author). See NOTICE.
import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIP } from 'node:net';
import type { AddressInfo, LookupFunction, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isForbiddenAddress } from './address-guard.ts';
import { UsageMeter } from './meter.ts';
import type { Usage } from './meter.ts';
import { DEFAULT_ROUTES, matchRoute } from './routes.ts';
import { candidateTokens, TokenStore } from './tokens.ts';
import { CredProxyError } from './types.ts';
import type { CredentialProxy, CredentialProxyOptions, ProxyEvent, ProxyRole } from './types.ts';
import type { RoomRole } from '../rooms/types.ts';

const defaultLookup = async (host: string): Promise<string[]> => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Headers that are never copied between a room and the upstream (in either direction). The room's own credentials are among them. */
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'authorization', 'x-api-key', 'accept-encoding',
]);

/**
 * Starts the host credential proxy. A room holds a short-lived session token and no model key; the proxy checks the token, the role and the route, adds
 * the real key to the upstream request, meters the answer and refuses once the spend cap is reached. The key lives in this function's closure only: it
 * is not in an event, in a response header or in anything a room can read.
 */
const CACHE_WRITE_MULTIPLIER = 2;
const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024;

/** Reads a request body to the end, refusing one over `max` bytes (413) or slower than `ms` (408). */
function readBody(req: IncomingMessage, max: number, ms: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (status: number, message: string): void => { if (!done) { done = true; clearTimeout(timer); reject(Object.assign(new Error(message), { status })); } };
    const timer = setTimeout(() => fail(408, 'the request body took too long'), ms);
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > max) return fail(413, `the request body is over ${max} bytes`);
      parts.push(d);
    });
    req.on('end', () => { if (!done) { done = true; clearTimeout(timer); resolve(Buffer.concat(parts)); } });
    req.on('error', () => fail(400, 'the request body could not be read'));
    req.on('aborted', () => fail(400, 'the request was aborted'));
  });
}

export async function startCredentialProxy(o: CredentialProxyOptions): Promise<CredentialProxy> {
  if (!Number.isFinite(o.spendCapUsd) || o.spendCapUsd < 0) throw new CredProxyError('spendCapUsd must be a non-negative number');
  const routes = o.routes ?? DEFAULT_ROUTES;
  const tokens = new TokenStore(o.now, o.defaultTokenTtlMs);
  const events: ProxyEvent[] = [];
  const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
  const guard = o.addressGuard ?? isForbiddenAddress;
  const lookup = o.lookup ?? defaultLookup;
  const tunnelPorts = o.tunnelPorts ?? [443];
  const sockets = new Set<Socket | Duplex>();
  let spentUsd = 0;
  let capExceeded = false;
  let unmeteredCause: string | null = null;
  let modelQueue: Promise<void> = Promise.resolve();

  const note = (e: ProxyEvent): void => {
    if (events.length < 1000) events.push(e);
  };
  /** A call may have been billed but cannot be metered: close the budget for good, and keep why. */
  const closeUnmetered = (cause: string): void => {
    capExceeded = true;
    unmeteredCause ??= cause;
  };
  const charge = (u: Usage | null, ok: boolean): void => {
    if (!ok) return; // an error response carries no billable usage
    if (!u) {
      closeUnmetered('a successful model response carried no usage numbers'); // fail closed
      return;
    }
    const input = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens;
    usage.inputTokens += input;
    usage.outputTokens += u.output_tokens;
    // Cache writes bill above the plain input rate (published multipliers: 1.25 for a five-minute cache, 2 for one hour); the upper bound is used so the estimate never under-counts. Cache reads bill below it and are counted at the plain rate (an over-count).
    const plainInput = u.input_tokens + u.cache_read_input_tokens;
    spentUsd += ((plainInput + u.cache_creation_input_tokens * CACHE_WRITE_MULTIPLIER) * o.priceUsdPerMTok.input + u.output_tokens * o.priceUsdPerMTok.output) / 1e6;
    if (spentUsd > o.spendCapUsd) capExceeded = true;
  };

  const server = createServer();
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const target = req.url ?? '';
    const role = tokens.roleOf(candidateTokens(req.headers));
    const deny = (status: number, reason: string): void => {
      note({ kind: 'deny', role: role ?? 'unauthenticated', target, reason });
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { type: 'arcfactory_proxy', message: reason } }));
    };
    if (!role) return deny(407, 'missing, invalid or expired session token');
    if (!target.startsWith('/')) return deny(403, 'absolute-form proxying is not allowed');
    if (role === 'prep') return deny(403, 'prep rooms may not call the model API');
    const route = matchRoute(req.method, target, routes);
    if (!route) return deny(403, 'only the allowed model routes may use the host credential');
    if (!o.credential) return deny(503, 'no model credential configured on the host');
    if (capExceeded || spentUsd >= o.spendCapUsd) return deny(402, `spend cap $${o.spendCapUsd} reached`);
    const up = o.upstream ?? { protocol: 'https:' as const, host: 'api.anthropic.com', port: 443 };
    if (!o.upstream && !o.allowlist.model.includes(up.host)) return deny(403, `${up.host} is not in the model allowlist`);
    const credential = o.credential;

    const forward = async (body: Buffer): Promise<void> => {
      if (res.destroyed || res.writableEnded || req.socket.destroyed) return; // the room gave up while queued
      // Re-check after the wait in the queue: earlier calls may have spent the budget.
      if (capExceeded || spentUsd >= o.spendCapUsd) return deny(402, `spend cap $${o.spendCapUsd} reached`);
      let pinned: LookupFunction | undefined;
      if (!o.upstream) {
        const addrs = await lookup(up.host).catch(() => [] as string[]);
        if (addrs.length === 0 || addrs.some(guard)) return deny(403, `${up.host} resolves to a forbidden address`);
        const family = isIP(addrs[0]!);
        pinned = (_h, _opts, cb) => cb(null, addrs[0]!, family);
      }
      const headers: OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
      headers['host'] = up.port === 443 || up.port === 80 ? up.host : `${up.host}:${up.port}`;
      headers['accept-encoding'] = 'identity';
      delete headers['transfer-encoding'];
      headers['content-length'] = String(body.length); // the body was read in full before it was queued
      headers[credential.header.toLowerCase()] = credential.value;
      usage.requests++;
      note({ kind: 'allow', role, target: `${up.host}${target}`, reason: route.billable ? 'model relay' : 'route relay' });
      const billable = route.billable;
      const send = up.protocol === 'https:' ? httpsRequest : httpRequest;

      await new Promise<void>((done) => {
        let settled = false;
        let complete = false;
        let idle = false;
        const settle = (): void => {
          if (!settled) {
            settled = true;
            done();
          }
        };
        const unmetered = (cause: string): void => {
          if (billable) closeUnmetered(idle ? 'the model call timed out' : cause);
        };
        const upstreamReq = send(
          { host: up.host, port: up.port, method: route.method, path: target, headers, servername: up.host, ...(pinned ? { lookup: pinned } : {}) },
          (upRes) => {
            const outHeaders: OutgoingHttpHeaders = {};
            for (const [k, v] of Object.entries(upRes.headers)) if (!HOP_HEADERS.has(k) && v !== undefined) outHeaders[k] = v;
            res.writeHead(upRes.statusCode ?? 502, outHeaders);
            const ok = (upRes.statusCode ?? 500) < 400;
            const meter = new UsageMeter(String(upRes.headers['content-type'] ?? ''));
            const dropped = (): void => {
              if (complete) return;
              complete = true;
              if (ok) unmetered('the model response ended early');
              res.destroy(); // end the room's request instead of leaving it hanging
              settle();
            };
            upRes.on('data', (d: Buffer) => meter.push(d));
            upRes.on('end', () => {
              if (complete) return;
              complete = true;
              if (billable) charge(meter.finish(), ok);
              settle();
            });
            upRes.on('aborted', dropped);
            upRes.on('error', dropped);
            upRes.on('close', () => {
              if (!upRes.complete) dropped();
            });
            upRes.pipe(res);
          },
        );
        upstreamReq.on('error', () => {
          if (complete) return;
          complete = true;
          unmetered('the connection to the model failed'); // the request may have reached the upstream: billing unknown
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json', connection: 'close' });
            res.end(JSON.stringify({ error: { type: 'arcfactory_proxy', message: 'upstream connection failed' } }));
          } else {
            res.destroy();
          }
          settle();
        });
        // A silent upstream must not wedge the serialized queue.
        upstreamReq.setTimeout(o.upstreamTimeoutMs ?? 600_000, () => {
          idle = true;
          upstreamReq.destroy(new Error('upstream idle timeout'));
        });
        res.on('close', () => {
          if (complete) return;
          complete = true; // the room disconnected mid-call: stop the upstream call, billing unknown
          unmetered('the room went away before the model answered');
          upstreamReq.destroy();
          settle();
        });
        upstreamReq.end(body);
      });
    };

    // The request body is read in full, with a size cap and a deadline, BEFORE the call joins the queue: a room that sends a huge or slow body cannot hold the
    // one serialized model slot (review #3, L5), and the `model` it names can be checked against the owner's allow-list (review #3, D5).
    readBody(req, o.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES, o.requestBodyTimeoutMs ?? 60_000).then((body) => {
      if (o.allowedModels !== undefined) {
        let model: unknown;
        try { model = (JSON.parse(body.toString('utf8')) as { model?: unknown }).model; } catch { return deny(400, 'the request body is not JSON, so its model cannot be checked'); }
        if (typeof model !== 'string' || !o.allowedModels.includes(model)) return deny(403, 'the requested model is not one the owner allowed (it would be priced wrongly)');
      }
      // At most one model call is in flight per proxy, so a burst can overshoot the cap by one call at most.
      const go = (): Promise<void> => forward(body);
      modelQueue = modelQueue.then(go, go).catch(() => undefined);
    }, (e: unknown) => deny((e as { status?: number }).status ?? 400, (e as Error).message));
  });

  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    const target = req.url ?? '';
    const role = tokens.roleOf(candidateTokens(req.headers));
    const deny = (status: 403 | 407 | 502, reason: string): void => {
      note({ kind: 'deny', role: role ?? 'unauthenticated', target, reason });
      const text = status === 403 ? 'Forbidden' : status === 407 ? 'Proxy Authentication Required' : 'Bad Gateway';
      client.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    if (!role) return deny(407, 'missing, invalid or expired session token');
    if (role !== 'prep') return deny(403, `${role} rooms may not open tunnels`);
    const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(target);
    if (!m) return deny(403, 'malformed CONNECT target');
    const host = m[1]!.toLowerCase();
    const port = Number(m[2]);
    if (isIP(host) !== 0) return deny(403, 'raw IP destinations are not allowed');
    if (!tunnelPorts.includes(port)) return deny(403, `port ${port} is not allowed`);
    if (!o.allowlist.packages.includes(host)) return deny(403, `${host} is not in the package allowlist`);
    void (async () => {
      const addrs = await lookup(host).catch(() => [] as string[]);
      if (addrs.length === 0 || addrs.some(guard)) return deny(403, `${host} resolves to a forbidden address`);
      const upstream = connect({ host: addrs[0]!, port, timeout: 15_000 });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        note({ kind: 'allow', role, target: `${host}:${port}`, reason: 'package tunnel' });
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
      upstream.on('error', () => {
        if (client.writable) deny(502, 'tunnel upstream failed');
        upstream.destroy();
      });
    })();
  });

  const listenHost = o.listenHost ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, listenHost, () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  return {
    host: listenHost,
    port,
    get spentUsd() {
      return spentUsd;
    },
    get capExceeded() {
      return capExceeded;
    },
    get unmetered() {
      return unmeteredCause;
    },
    get usage() {
      return { ...usage };
    },
    get events() {
      return events;
    },
    issueToken(role: RoomRole, opts?: { ttlMs?: number }): string {
      if (role === 'judge') throw new CredProxyError('judge rooms are offline and never receive a proxy session token');
      return tokens.issue(role as ProxyRole, opts?.ttlMs);
    },
    revokeToken(token: string): void {
      tokens.revoke(token);
    },
    close: () =>
      new Promise<void>((resolve) => {
        tokens.clear();
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
