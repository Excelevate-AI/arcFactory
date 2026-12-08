import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { buildFloorModel } from '../../src/floor/model.ts';
import { renderFloorFragment, renderFloorPage } from '../../src/floor/render.ts';
import { COOKIE, startFloorServer, tokenMatches } from '../../src/floor/server.ts';
import type { FloorServer, FloorSource } from '../../src/floor/server.ts';
import { everyStateLog, fullMap, NOW, policy } from './fixtures.ts';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

function fakeSource(): FloorSource & { events: ReturnType<typeof everyStateLog>; bump(): void; calls: number } {
  const s = {
    events: everyStateLog(), v: 1, calls: 0,
    model() { s.calls++; return buildFloorModel({ policy, map: fullMap(), events: s.events, now: NOW }); },
    version() { return `v${s.v}`; },
    bump() { s.v++; },
  };
  return s;
}

interface Res { status: number; headers: IncomingHttpHeaders; body: string }
function get(port: number, path: string, o: { method?: string; headers?: Record<string, string>; host?: string | null } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.host !== null) headers['Host'] = o.host ?? `127.0.0.1:${port}`;
    const r = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers, setHost: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body }); });
    });
    r.on('error', reject);
    r.end();
  });
}
const cookie = { Cookie: `${COOKIE}=${TOKEN}` };

async function withServer(fn: (s: FloorServer, src: ReturnType<typeof fakeSource>) => Promise<void>, over: { pollMs?: number; heartbeatMs?: number } = {}): Promise<void> {
  const src = fakeSource();
  const s = await startFloorServer({ source: src, token: TOKEN, pollMs: 20, heartbeatMs: 40, ...over });
  try { await fn(s, src); } finally { await s.close(); }
}

test('it binds the loopback address only, on an OS-assigned port, and prints a URL with a 128-bit token', async () => {
  const s = await startFloorServer({ source: fakeSource() });
  try {
    assert.equal(s.host, '127.0.0.1');
    assert.ok(s.port > 0);
    assert.match(s.token, /^[0-9a-f]{32}$/);
    assert.equal(s.url, `http://127.0.0.1:${s.port}/?t=${s.token}`);
    const other = await startFloorServer({ source: fakeSource() });
    assert.notEqual(other.token, s.token, 'a fresh token per session');
    await other.close();
  } finally { await s.close(); }
});

test('the listening socket is on 127.0.0.1 and not on any other interface', async () => {
  const net = await import('node:net');
  const s = await startFloorServer({ source: fakeSource() });
  try {
    // A connection to 127.0.0.1 works; the server's own address is not a wildcard.
    await new Promise<void>((res, rej) => { const c = net.connect(s.port, '127.0.0.1', () => { c.destroy(); res(); }); c.on('error', rej); });
    const src = readFileSync(new URL('../../src/floor/server.ts', import.meta.url), 'utf8');
    assert.equal(/0\.0\.0\.0|'::'|"::"/.test(src.replace(/\/\/.*$/gm, '')), false);
  } finally { await s.close(); }
});

test('shutdown releases the port', async () => {
  const s = await startFloorServer({ source: fakeSource() });
  const port = s.port;
  await s.close();
  await new Promise<void>((res, rej) => {
    const probe = createServer();
    probe.once('error', rej);
    probe.listen({ port, host: '127.0.0.1' }, () => { probe.close(() => res()); });
  });
});

test('the token is required on every route: missing, wrong, and query-only all behave, and the cookie alone is enough afterwards', async () => {
  await withServer(async (s) => {
    for (const path of ['/', '/fragment', '/events', '/healthz', '/nope']) {
      const none = await get(s.port, path);
      assert.equal(none.status, 403, `${path} without a token`);
      assert.equal(none.body, 'refused\n');
      const wrong = await get(s.port, path, { headers: { Cookie: `${COOKIE}=${'0'.repeat(32)}` } });
      assert.equal(wrong.status, 403, `${path} with a wrong cookie`);
      const wrongQuery = await get(s.port, `${path}?t=${'0'.repeat(32)}`);
      assert.equal(wrongQuery.status, 403, `${path} with a wrong query token`);
      assert.equal(wrongQuery.headers['set-cookie'], undefined);
      const wrongName = await get(s.port, path, { headers: { Cookie: `other=${TOKEN}` } });
      assert.equal(wrongName.status, 403);
    }
    // healthz is "ok" and still needs the token
    const health = await get(s.port, '/healthz', { headers: cookie });
    assert.equal(health.status, 200);
    assert.equal(health.body, 'ok');
    // the first request carries the token: cookie set, redirect to a token-free URL
    const first = await get(s.port, `/?t=${TOKEN}`);
    assert.equal(first.status, 302);
    assert.equal(first.headers['location'], '/');
    assert.deepEqual(first.headers['set-cookie'], [`${COOKIE}=${TOKEN}; HttpOnly; SameSite=Strict; Path=/`]);
    assert.equal(first.body, '');
    const frag = await get(s.port, `/fragment?t=${TOKEN}`);
    assert.equal(frag.headers['location'], '/fragment');
    // a token on the URL of any other route also redirects, so a token never stays in the address bar
    assert.equal((await get(s.port, `/events?t=${TOKEN}`)).status, 302);
  });
});

test('the page and the fragment are the renderer\'s own output for the model as it is now', async () => {
  await withServer(async (s, src) => {
    const model = buildFloorModel({ policy, map: fullMap(), events: src.events, now: NOW });
    const page = await get(s.port, '/', { headers: cookie });
    assert.equal(page.status, 200);
    assert.equal(page.body, renderFloorPage(model, { mode: 'live' }));
    const frag = await get(s.port, '/fragment', { headers: cookie });
    assert.equal(frag.body, renderFloorFragment(model, { mode: 'live' }));
    assert.ok(page.body.includes(frag.body), 'a swapped fragment equals the fragment of a fresh page');
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    // the model is rebuilt on each request, so the view follows the log
    const before = src.calls;
    await get(s.port, '/fragment', { headers: cookie });
    assert.equal(src.calls, before + 1);
    src.events = src.events.slice(0, 20);
    const shorter = await get(s.port, '/fragment', { headers: cookie });
    assert.notEqual(shorter.body, frag.body);
  });
});

test('Host must be this server\'s loopback name and port: a rebinding Host is refused with no detail', async () => {
  await withServer(async (s) => {
    for (const host of ['evil.example', `evil.example:${s.port}`, `127.0.0.1:${s.port + 1}`, '127.0.0.1', 'localhost', `[::1]:${s.port}`, `127.0.0.1.evil.example:${s.port}`]) {
      const r = await get(s.port, '/', { headers: cookie, host });
      assert.equal(r.status, 421, `Host "${host}"`);
      assert.equal(r.body, 'refused\n');
    }
    // An empty or missing Host never reaches the handler: Node itself answers 400.
    for (const host of ['', null]) assert.ok([400, 421].includes((await get(s.port, '/', { headers: cookie, host })).status));
    for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`, `LocalHost:${s.port}`]) assert.equal((await get(s.port, '/healthz', { headers: cookie, host })).status, 200, host);
    // the token alone does not rescue a bad Host
    assert.equal((await get(s.port, `/?t=${TOKEN}`, { host: 'evil.example' })).status, 421);
  });
});

test('a foreign Origin is refused (fetch and EventSource); the server\'s own Origin is fine; none is fine', async () => {
  await withServer(async (s) => {
    for (const origin of ['http://evil.example', 'https://127.0.0.1:' + s.port, `http://127.0.0.1:${s.port + 1}`, 'null', 'http://localhost']) {
      for (const path of ['/fragment', '/events', '/healthz']) assert.equal((await get(s.port, path, { headers: { ...cookie, Origin: origin } })).status, 403, `${origin} ${path}`);
    }
    assert.equal((await get(s.port, '/fragment', { headers: { ...cookie, Origin: `http://127.0.0.1:${s.port}` } })).status, 200);
    assert.equal((await get(s.port, '/healthz', { headers: { ...cookie, Origin: `http://localhost:${s.port}` }, host: `localhost:${s.port}` })).status, 200);
    assert.equal((await get(s.port, '/fragment', { headers: cookie })).status, 200);
  });
});

test('only GET and HEAD: every other method is 405 with an Allow header, with or without the token', async () => {
  await withServer(async (s) => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE']) {
      for (const headers of [cookie, {}]) {
        const r = await get(s.port, '/', { method, headers });
        assert.equal(r.status, 405, method);
        assert.equal(r.headers['allow'], 'GET, HEAD');
        assert.equal(r.headers['access-control-allow-origin'], undefined);
      }
    }
    const head = await get(s.port, '/', { method: 'HEAD', headers: cookie });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal((await get(s.port, '/', { method: 'HEAD' })).status, 403, 'HEAD needs the token too');
  });
});

test('no CORS header is ever sent, and the security headers are on every kind of response', async () => {
  await withServer(async (s) => {
    const responses = [
      await get(s.port, '/', { headers: cookie }), await get(s.port, '/fragment', { headers: cookie }), await get(s.port, '/healthz', { headers: cookie }),
      await get(s.port, '/'), await get(s.port, '/missing', { headers: cookie }), await get(s.port, `/?t=${TOKEN}`), await get(s.port, '/', { method: 'POST' }),
      await get(s.port, '/', { host: 'evil.example' }), await get(s.port, '/', { headers: { ...cookie, Origin: 'http://evil.example' } }),
      await get(s.port, `/${'a'.repeat(3000)}`, { headers: cookie }),
    ];
    for (const r of responses) {
      for (const h of Object.keys(r.headers)) assert.equal(h.startsWith('access-control-'), false, `${h} on ${r.status}`);
      assert.equal(r.headers['cache-control'], 'no-store', String(r.status));
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'none'/);
    }
    const page = responses[0]!;
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
    assert.match(String(page.headers['content-security-policy']), /connect-src 'self'/);
  });
});

test('long URLs and unknown paths are refused; a path-like URL cannot read anything', async () => {
  await withServer(async (s) => {
    assert.equal((await get(s.port, `/${'a'.repeat(3000)}`, { headers: cookie })).status, 414);
    for (const path of ['/index.html', '/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/fragment/../../x', '/floor.html', '//etc/passwd', '/package.json', '/healthz/x']) {
      const r = await get(s.port, path, { headers: cookie });
      assert.ok(r.status === 404 || r.status === 414 || r.status === 400, `${path}: ${r.status}`);
      assert.equal(r.body, 'refused\n');
    }
  });
});

test('the server module reads no file: it imports neither node:fs nor node:path, and has no static route', () => {
  const src = readFileSync(new URL('../../src/floor/server.ts', import.meta.url), 'utf8');
  assert.equal(/from 'node:(fs|path|fs\/promises)'|require\(/.test(src), false);
  assert.equal(/createReadStream|readFile|sendFile|serve-static/.test(src), false);
});

test('/events sends the version on connect, again when the log changes, heartbeats, and cleans up on disconnect', async () => {
  await withServer(async (s, src) => {
    const chunks: string[] = [];
    let closed = false;
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: s.port, path: '/events', headers: { Host: `127.0.0.1:${s.port}`, ...cookie }, setHost: false }, resolve);
      r.on('error', reject); r.end();
    });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /^text\/event-stream/);
    assert.equal(res.headers['cache-control'], 'no-store');
    res.setEncoding('utf8');
    res.on('data', (c: string) => chunks.push(c));
    res.on('close', () => { closed = true; });
    const until = async (pred: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(pred(), chunks.join('|')); };
    await until(() => chunks.join('').includes('data: v1\n\n'));
    await until(() => chunks.join('').includes(': ping\n\n'));
    src.bump();
    await until(() => chunks.join('').includes('data: v2\n\n'));
    const text = chunks.join('');
    assert.equal(text.split('data: v1\n\n').length, 2, 'an unchanged version is not repeated');
    res.destroy();
    await until(() => closed);
    // after the disconnect the server stops polling for that client: a bump sends nothing and the server still serves
    src.bump();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await get(s.port, '/healthz', { headers: cookie })).status, 200);
  });
});

test('closing the server ends open /events streams and frees them', async () => {
  const src = fakeSource();
  const s = await startFloorServer({ source: src, token: TOKEN, pollMs: 20, heartbeatMs: 40 });
  const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: s.port, path: '/events', headers: { Host: `127.0.0.1:${s.port}`, ...cookie }, setHost: false }, resolve);
    r.on('error', reject); r.end();
  });
  const ended = new Promise<void>((r) => { res.on('close', () => r()); res.on('error', () => r()); res.resume(); });
  await s.close();
  await ended;
});

test('a source that throws gives a bare 500, never its message', async () => {
  const s = await startFloorServer({ source: { model() { throw new Error('secret path /home/x/.ssh'); }, version: () => 'v' }, token: TOKEN });
  try {
    const r = await get(s.port, '/', { headers: cookie });
    assert.equal(r.status, 500);
    assert.equal(r.body.includes('secret'), false);
  } finally { await s.close(); }
});

test('tokenMatches is exact and constant-time over any length', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches(TOKEN.slice(0, -1), TOKEN), false);
  assert.equal(tokenMatches(`${TOKEN}0`, TOKEN), false);
  assert.equal(tokenMatches('', TOKEN), false);
  assert.equal(tokenMatches(undefined, TOKEN), false);
  const src = readFileSync(new URL('../../src/floor/server.ts', import.meta.url), 'utf8');
  assert.match(src, /timingSafeEqual/);
});
