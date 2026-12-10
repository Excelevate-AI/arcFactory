import { request as httpRequest, createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { startCredentialProxy } from '../../src/credproxy/proxy.ts';
import type { CredentialProxy, CredentialProxyOptions } from '../../src/credproxy/types.ts';

export const REAL_KEY = 'sk-ant-REAL-KEY-0123456789abcdef-never-in-a-room';

export interface Seen { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string }
export interface StandIn { port: number; seen: Seen[]; close(): Promise<void>; respond: (req: Seen) => { status: number; contentType?: string; body: string } }

/** A local stand-in for the model API. It records every request it receives and answers with `respond` (default: a JSON message with usage). */
export async function startStandIn(respond?: StandIn['respond']): Promise<StandIn> {
  const seen: Seen[] = [];
  const s: StandIn = {
    port: 0, seen,
    respond: respond ?? (() => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1000, output_tokens: 0 } }) })),
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d)).on('end', () => {
      const entry: Seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(entry);
      const out = s.respond(entry);
      res.writeHead(out.status, { 'content-type': out.contentType ?? 'application/json' });
      res.end(out.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  s.port = (server.address() as AddressInfo).port;
  return s;
}

export async function startProxy(standIn: StandIn | null, over: Partial<CredentialProxyOptions> = {}): Promise<CredentialProxy> {
  return startCredentialProxy({
    allowlist: { model: ['api.anthropic.com'], packages: ['registry.test'] },
    spendCapUsd: 10,
    priceUsdPerMTok: { input: 1000, output: 1000 },
    credential: { header: 'x-api-key', value: REAL_KEY },
    ...(standIn ? { upstream: { protocol: 'http:' as const, host: '127.0.0.1', port: standIn.port } } : {}),
    ...over,
  });
}

export interface Reply { status: number; headers: IncomingHttpHeaders; body: string }

/** What a room-side client sees. */
export function call(proxy: CredentialProxy, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: proxy.port, method: o.method ?? 'POST', path: o.path ?? '/v1/messages', headers: { 'content-type': 'application/json', ...(o.headers ?? {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d)).on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(o.body ?? '{"model":"x","messages":[]}');
  });
}

/** Raw bytes in, raw bytes out, for requests a normal client will not build (absolute-form targets). */
export function raw(proxy: CredentialProxy, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port: proxy.port });
    const chunks: Buffer[] = [];
    s.on('data', (d: Buffer) => chunks.push(d)).on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))).on('error', reject);
    s.write(text);
  });
}

export const bearer = (t: string): Record<string, string> => ({ authorization: `Bearer ${t}` });
