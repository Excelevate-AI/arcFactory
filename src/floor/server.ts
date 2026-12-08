// The live view's server. Loopback only, one unguessable token per session, Host and Origin checked, GET and HEAD only, no CORS, no file route.
// It imports neither `node:fs` nor `node:path`: the only way anything reaches a response is `source.model()`, which the caller built from the
// run log and the signed records. There is no static-file route, so there is no path to traverse.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { contentSecurityPolicy, renderFloorFragment, renderFloorPage } from './render.ts';
import type { FloorModel } from './types.ts';

export interface FloorSource {
  /** Builds the model from the log as it is now. */
  model(): FloorModel | Promise<FloorModel>;
  /** A cheap token that changes when the log (or the map) does: a stat, not a read. */
  version(): string;
}

export interface FloorServerOptions {
  source: FloorSource;
  /** 0 or absent: the operating system picks a free port. */
  port?: number;
  /** Test seam: a fixed token. Production uses 16 random bytes. */
  token?: string;
  pollMs?: number;
  heartbeatMs?: number;
}

export interface FloorServer {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly token: string;
  /** The one URL that carries the token (its first request sets the cookie and redirects to a token-free URL). */
  readonly url: string;
  close(): Promise<void>;
}

export const COOKIE = 'arcfactory_floor';
const HOST = '127.0.0.1' as const;
const MAX_URL = 2048;
const MAX_SSE = 16;

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();
/** Constant-time equality of two strings of any length (both are hashed to 32 bytes first). */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

function cookieToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return undefined;
}

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

export function startFloorServer(opts: FloorServerOptions): Promise<FloorServer> {
  const token = opts.token ?? randomBytes(16).toString('hex');
  const pollMs = opts.pollMs ?? 1000;
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const sse = new Set<{ res: ServerResponse; stop(): void }>();
  const sockets = new Set<Socket>();
  let port = 0;

  const send = (res: ServerResponse, status: number, headers: Record<string, string>, body = ''): void => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", ...headers });
    res.end(body);
  };
  // A refusal says nothing about why: a probing page learns no more than the status.
  const refuse = (res: ServerResponse, status: number, extra: Record<string, string> = {}): void =>
    send(res, status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }, status === 405 ? 'method not allowed\n' : 'refused\n');

  const handler = (req: IncomingMessage, res: ServerResponse): void | Promise<void> => {
    const url = req.url ?? '';
    if (url.length > MAX_URL || !url.startsWith('/')) return refuse(res, 414);
    // 1. DNS rebinding: the Host header must be this server's own loopback name and port.
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return refuse(res, 421);
    // 2. Only reads.
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res, 405, { Allow: 'GET, HEAD' });
    // 3. A browser attaches Origin to fetch and EventSource: only our own is accepted.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`) return refuse(res, 403);
    // 4. The session token, on every request.
    let parsed: URL;
    try { parsed = new URL(url, `http://${host}`); } catch { return refuse(res, 400); }
    const queryToken = parsed.searchParams.get('t');
    if (queryToken !== null) {
      if (!tokenMatches(queryToken, token)) return refuse(res, 403);
      parsed.searchParams.delete('t');
      return send(res, 302, {
        'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        Location: `${parsed.pathname}${parsed.search}`, 'Content-Length': '0',
      });
    }
    if (!tokenMatches(cookieToken(req.headers.cookie), token)) return refuse(res, 403);

    const head = req.method === 'HEAD';
    switch (parsed.pathname) {
      case '/healthz':
        return send(res, 200, { 'Content-Type': 'text/plain; charset=utf-8' }, head ? '' : 'ok');
      case '/':
      case '/fragment': {
        const isPage = parsed.pathname === '/';
        return Promise.resolve().then(() => opts.source.model()).then((model) => {
          const html = isPage ? renderFloorPage(model, { mode: 'live' }) : renderFloorFragment(model, { mode: 'live' });
          const headers: Record<string, string> = { 'Content-Type': 'text/html; charset=utf-8' };
          if (isPage) headers['Content-Security-Policy'] = `${contentSecurityPolicy('live')}; frame-ancestors 'none'`;
          send(res, 200, headers, head ? '' : html);
        }, () => { refuse(res, 500); });
      }
      case '/events':
        return events(req, res, head);
      default:
        return refuse(res, 404);
    }
  };

  const events = (req: IncomingMessage, res: ServerResponse, head: boolean): void => {
    if (sse.size >= MAX_SSE) return refuse(res, 503);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    if (head) { res.end(); return; }
    const version = (): string => { try { return opts.source.version(); } catch { return 'unavailable'; } };
    let last = version();
    res.write(`retry: 3000\ndata: ${last}\n\n`);
    const poll = setInterval(() => {
      const v = version();
      if (v !== last) { last = v; res.write(`data: ${v}\n\n`); }
    }, pollMs);
    const beat = setInterval(() => { res.write(': ping\n\n'); }, heartbeatMs);
    const entry = { res, stop() { clearInterval(poll); clearInterval(beat); sse.delete(entry); } };
    sse.add(entry);
    req.on('close', entry.stop);
    res.on('close', entry.stop);
    res.on('error', entry.stop);
  };

  const server: Server = createServer({ maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 10_000 }, handler);
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // 127.0.0.1 only: never 0.0.0.0 and never ::. A name could resolve to something wider, so the literal address is used.
    server.listen({ port: opts.port ?? 0, host: HOST }, () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') { reject(new Error('the floor server has no address')); return; }
      port = addr.port;
      resolve({
        host: HOST, port, token, url: `http://${HOST}:${port}/?t=${token}`,
        close: () => new Promise<void>((done) => {
          for (const e of [...sse]) { e.stop(); e.res.destroy(); }
          server.close(() => done());
          server.closeAllConnections();
          for (const s of sockets) s.destroy();
        }),
      });
    });
  });
}
