import { test, afterEach } from 'node:test';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { CredProxyError } from '../../src/credproxy/types.ts';
import type { CredentialProxy } from '../../src/credproxy/types.ts';
import { bearer, call, raw, REAL_KEY, startProxy, startStandIn } from './helpers.ts';
import type { StandIn } from './helpers.ts';

// The credential proxy against a LOCAL stand-in upstream (plain http on loopback): the real key is injected on the host side only; a room holds a
// short-lived token. No network is used and no real model API is called.

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function setup(over: Parameters<typeof startProxy>[1] = {}, respond?: StandIn['respond']): Promise<{ proxy: CredentialProxy; up: StandIn }> {
  const up = await startStandIn(respond);
  const proxy = await startProxy(up, over);
  closers.push(() => proxy.close(), () => up.close());
  return { proxy, up };
}

test('a valid token is accepted in every header a client may use; the real key is added upstream and the room\'s own credentials are stripped', async () => {
  const { proxy, up } = await setup();
  const token = proxy.issueToken('builder');
  const basic = `Basic ${Buffer.from(`af:${token}`).toString('base64')}`;
  for (const headers of [{ 'x-api-key': token }, bearer(token), { 'proxy-authorization': `Bearer ${token}` }, { 'proxy-authorization': basic }]) {
    const r = await call(proxy, { headers });
    assert.equal(r.status, 200, JSON.stringify(headers));
    assert.match(r.body, /"id":"msg_1"/);
  }
  assert.equal(up.seen.length, 4);
  for (const s of up.seen) {
    assert.equal(s.headers['x-api-key'], REAL_KEY);
    assert.equal(s.url, '/v1/messages');
    assert.ok(!JSON.stringify(s.headers).includes(token), 'the session token never goes upstream');
    assert.equal(s.headers['authorization'], undefined);
    assert.equal(s.headers['proxy-authorization'], undefined);
    assert.equal(s.headers['host'], `127.0.0.1:${up.port}`);
    assert.equal(s.body, '{"model":"x","messages":[]}');
  }
  assert.deepEqual(proxy.usage, { requests: 4, inputTokens: 4000, outputTokens: 0 });
});

test('a credential sent as Authorization replaces the room\'s own Authorization header, whatever its case', async () => {
  const { proxy, up } = await setup({ credential: { header: 'Authorization', value: `Bearer ${REAL_KEY}` } });
  const token = proxy.issueToken('builder');
  await call(proxy, { headers: { 'X-Api-Key': token, authorization: 'Bearer attacker-supplied' } });
  assert.deepEqual([up.seen[0]!.headers['authorization'], up.seen[0]!.headers['x-api-key']], [`Bearer ${REAL_KEY}`, undefined]);
});

test('missing, wrong, malformed, revoked and expired tokens are refused with 407 and nothing reaches the upstream', async () => {
  let clock = 1_000_000;
  const { proxy, up } = await setup({ now: () => clock, defaultTokenTtlMs: 60_000 });
  const good = proxy.issueToken('builder');
  const wrong = 'f'.repeat(64);
  const refusals: Array<Record<string, string>> = [{}, { 'x-api-key': wrong }, bearer(wrong), { 'x-api-key': good.slice(0, 63) }, { 'x-api-key': good.toUpperCase() }, { 'x-api-key': `${good}0` }, { 'x-api-key': REAL_KEY }, { authorization: 'Bearer' }, { authorization: `Basic ${good}` }];
  for (const headers of refusals) assert.equal((await call(proxy, { headers })).status, 407, JSON.stringify(headers));
  assert.equal(up.seen.length, 0);

  assert.equal((await call(proxy, { headers: bearer(good) })).status, 200);
  clock += 59_999;
  assert.equal((await call(proxy, { headers: bearer(good) })).status, 200, 'still valid one millisecond before it expires');
  clock += 1;
  const expired = await call(proxy, { headers: bearer(good) });
  assert.equal(expired.status, 407, 'expired at its lifetime');
  assert.match(expired.body, /expired/);
  assert.equal(up.seen.length, 2);

  const short = proxy.issueToken('builder', { ttlMs: 5 });
  clock += 6;
  assert.equal((await call(proxy, { headers: bearer(short) })).status, 407, 'a per-token lifetime is honoured');
  const revoked = proxy.issueToken('builder');
  assert.equal((await call(proxy, { headers: bearer(revoked) })).status, 200);
  proxy.revokeToken(revoked);
  assert.equal((await call(proxy, { headers: bearer(revoked) })).status, 407);
  assert.equal(up.seen.length, 3);
  assert.ok(proxy.events.some((e) => e.kind === 'deny' && e.role === 'unauthenticated'));
});

test('tokens are 256-bit random, distinct, and bounded in lifetime; a judge room can never hold one', async () => {
  const { proxy } = await setup();
  const a = proxy.issueToken('builder');
  const b = proxy.issueToken('builder');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.throws(() => proxy.issueToken('judge'), (e: unknown) => e instanceof CredProxyError && /judge rooms are offline/.test(e.message));
  for (const ttlMs of [0, -1, NaN, Infinity, 25 * 3600_000]) assert.throws(() => proxy.issueToken('builder', { ttlMs }), CredProxyError, String(ttlMs));
});

test('only the allowed routes carry the credential: other methods, paths, traversal, encoded dots, odd queries and absolute-form targets are refused', async () => {
  const { proxy, up } = await setup();
  const headers = bearer(proxy.issueToken('builder'));
  const denied: Array<[string, string]> = [
    ['GET', '/v1/messages'], ['PUT', '/v1/messages'], ['DELETE', '/v1/messages'], ['POST', '/v1/models'], ['POST', '/v1/messages/batches'], ['POST', '/v1/messages/'],
    ['POST', '/'], ['POST', '/v1/messages/../models'], ['POST', '/v1/messages%2f..%2fmodels'], ['POST', '/v1/%2e%2e/messages'], ['POST', '/v1/messages?a=b c'],
    ['POST', '/v1/messages?x=%0d%0aEvil:1'], ['POST', '/v1/messages#frag'], ['POST', '/v1\\messages'], ['POST', '/v1/MESSAGES'],
  ];
  for (const [method, path] of denied) {
    const r = await raw(proxy, `${method} ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: ${headers['authorization']}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    assert.match(r, /^HTTP\/1\.1 (403|400) /, `${method} ${path}: ${r.split('\r\n')[0]}`);
  }
  const abs = await raw(proxy, `POST http://api.anthropic.com/v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nAuthorization: ${headers['authorization']}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  assert.match(abs, /^HTTP\/1\.1 403 /);
  assert.equal(up.seen.length, 0, 'nothing refused reached the upstream');
  assert.equal((await call(proxy, { headers, path: '/v1/messages?beta=true' })).status, 200);
  assert.equal((await call(proxy, { headers, path: '/v1/messages/count_tokens' })).status, 200);
  assert.equal(up.seen.map((s) => s.url).join(' '), '/v1/messages?beta=true /v1/messages/count_tokens');
  assert.ok(proxy.events.filter((e) => e.kind === 'deny').length >= denied.length);
});

test('a prep room may not call the model API, and a missing credential is a 503, not a leak', async () => {
  const { proxy, up } = await setup();
  const prep = proxy.issueToken('prep');
  const r = await call(proxy, { headers: bearer(prep) });
  assert.equal(r.status, 403);
  assert.match(r.body, /prep rooms may not call the model API/);
  assert.equal(up.seen.length, 0);
  const none = await setup({ credential: null });
  assert.equal((await call(none.proxy, { headers: bearer(none.proxy.issueToken('builder')) })).status, 503);
  assert.equal(none.up.seen.length, 0);
});

test('the spend cap is enforced: the call that crosses it is the last one, and later calls are refused with 402', async () => {
  // each call costs $1 (1000 input tokens at $1000 per million); the cap is $2.50
  const { proxy, up } = await setup({ spendCapUsd: 2.5 });
  const headers = bearer(proxy.issueToken('builder'));
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await call(proxy, { headers })).status);
  assert.deepEqual(statuses, [200, 200, 200, 402, 402]);
  assert.equal(up.seen.length, 3);
  assert.equal(proxy.spentUsd, 3);
  assert.equal(proxy.capExceeded, true);
  assert.equal(proxy.unmetered, null);
  const r = await call(proxy, { headers });
  assert.match(r.body, /spend cap \$2\.5 reached/);
  assert.equal((await call(proxy, { headers, path: '/v1/messages/count_tokens' })).status, 402, 'once the budget is closed, no route uses the credential');
});

test('a burst cannot overshoot the cap by more than one call: model calls are serialized', async () => {
  const { proxy, up } = await setup({ spendCapUsd: 1.5 });
  const headers = bearer(proxy.issueToken('builder'));
  const all = await Promise.all(Array.from({ length: 6 }, () => call(proxy, { headers })));
  assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 402, 402, 402, 402]);
  assert.equal(up.seen.length, 2);
});

test('metering fails closed: a success with no usage, an error status, and a stream are each handled as the rules say', async () => {
  // no usage numbers in a successful answer: the call may have been billed, so the budget closes
  const noUsage = await setup({}, () => ({ status: 200, contentType: 'application/json', body: '{"id":"m"}' }));
  const h1 = bearer(noUsage.proxy.issueToken('builder'));
  assert.equal((await call(noUsage.proxy, { headers: h1 })).status, 200);
  assert.equal(noUsage.proxy.capExceeded, true);
  assert.match(noUsage.proxy.unmetered ?? '', /no usage numbers/);
  assert.equal((await call(noUsage.proxy, { headers: h1 })).status, 402);

  // an error answer carries no billable usage and does not close the budget
  const err = await setup({}, () => ({ status: 529, contentType: 'application/json', body: '{"error":{"type":"overloaded_error"}}' }));
  const h2 = bearer(err.proxy.issueToken('builder'));
  assert.equal((await call(err.proxy, { headers: h2 })).status, 529);
  assert.deepEqual([err.proxy.spentUsd, err.proxy.capExceeded], [0, false]);

  // a server-sent-event stream: the cumulative usage fields count once, the largest value wins
  const sse = ['event: message_start', `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 400, output_tokens: 1 } } })}`, '', 'event: message_delta', `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 200 } })}`, '', ''].join('\n');
  const stream = await setup({}, () => ({ status: 200, contentType: 'text/event-stream', body: sse }));
  const h3 = bearer(stream.proxy.issueToken('builder'));
  assert.equal((await call(stream.proxy, { headers: h3 })).status, 200);
  assert.deepEqual(stream.proxy.usage, { requests: 1, inputTokens: 400, outputTokens: 200 });
  assert.equal(stream.proxy.spentUsd, (400 * 1000 + 200 * 1000) / 1e6);

  // an upstream that cannot be reached: the call might have been billed, so the budget closes and the room gets a 502
  const dead = await startProxy(null, { upstream: { protocol: 'http:', host: '127.0.0.1', port: 1 } });
  closers.push(() => dead.close());
  assert.equal((await call(dead, { headers: bearer(dead.issueToken('builder')) })).status, 502);
  assert.match(dead.unmetered ?? '', /connection to the model failed/);
});

test('the real key is nowhere a room can read it or a log can keep it: not in any response, header, event, or process output', async () => {
  const out: string[] = [];
  const so = process.stdout.write.bind(process.stdout);
  const se = process.stderr.write.bind(process.stderr);
  const spy = (chunk: unknown): boolean => { out.push(String(chunk)); return true; };
  const { proxy, up } = await setup({}, (req) => (req.url?.includes('boom') ? { status: 500, body: '{"error":"upstream trouble"}' } : { status: 200, contentType: 'application/json', body: '{"usage":{"input_tokens":1,"output_tokens":1}}' }));
  const token = proxy.issueToken('builder');
  const seenByRoom: string[] = [];
  (process.stdout as { write: unknown }).write = spy;
  (process.stderr as { write: unknown }).write = spy;
  try {
    for (const path of ['/v1/messages', '/v1/messages?boom=1', '/v1/messages/count_tokens', '/v1/models', '/nope']) {
      for (const headers of [bearer(token), bearer('0'.repeat(64)), {}]) {
        const r = await call(proxy, { headers, path });
        seenByRoom.push(JSON.stringify(r));
      }
    }
    seenByRoom.push(await raw(proxy, `GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n`));
  } finally {
    (process.stdout as { write: unknown }).write = so;
    (process.stderr as { write: unknown }).write = se;
  }
  assert.ok(up.seen.length > 0 && up.seen.every((s) => s.headers['x-api-key'] === REAL_KEY), 'the stand-in did receive the key');
  const everything = [...seenByRoom, JSON.stringify(proxy.events), JSON.stringify(proxy.usage), String(proxy.unmetered), ...out].join('\n');
  assert.ok(!everything.includes(REAL_KEY), 'the key appears in nothing a room or a log can see');
  assert.ok(!everything.includes(token), 'neither does a session token appear in the proxy\'s own events');
  assert.ok(!JSON.stringify(Object.getOwnPropertyNames(proxy)).includes('credential'), 'the proxy object exposes no credential property');
});

test('the default upstream is checked: a host outside the allowlist, or one that resolves to a private or loopback address, is refused before any connection', async () => {
  const lookups: string[] = [];
  const make = async (over: Parameters<typeof startProxy>[1]) => { const p = await startProxy(null, over); closers.push(() => p.close()); return p; };
  const notListed = await make({ allowlist: { model: ['other.example'], packages: [] } });
  const r0 = await call(notListed, { headers: bearer(notListed.issueToken('builder')) });
  assert.equal(r0.status, 403);
  assert.match(r0.body, /not in the model allowlist/);
  for (const addr of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fd00::1']) {
    const p = await make({ lookup: async (h) => { lookups.push(h); return ['8.8.8.8', addr]; } });
    const r = await call(p, { headers: bearer(p.issueToken('builder')) });
    assert.equal(r.status, 403, addr);
    assert.match(r.body, /resolves to a forbidden address/, addr);
    assert.equal(p.usage.requests, 0);
  }
  const none = await make({ lookup: async () => [] });
  assert.equal((await call(none, { headers: bearer(none.issueToken('builder')) })).status, 403);
  assert.ok(lookups.every((h) => h === 'api.anthropic.com'));
});

// ---------- CONNECT tunnels (a prep room installing packages) ----------

function connectVia(proxy: CredentialProxy, target: string, auth?: string): Promise<{ status: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port: proxy.port });
    let buf = '';
    s.on('error', reject);
    s.on('data', function onData(d: Buffer) {
      buf += d.toString('latin1');
      if (!buf.includes('\r\n\r\n')) return;
      s.off('data', onData);
      resolve({ status: buf.split('\r\n')[0]!, socket: s });
    });
    s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`);
  });
}
const basicFor = (t: string): string => `Basic ${Buffer.from(`af:${t}`).toString('base64')}`;

test('CONNECT: only a prep room, only an allowlisted host on an allowed port, never a raw IP or a forbidden address; an allowed tunnel carries bytes', async () => {
  const tcp = createServer((c) => { c.on('data', (d) => c.write(`echo:${d.toString()}`)); c.on('error', () => undefined); });
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
  closers.push(() => new Promise<void>((r) => { tcp.close(() => r()); }));
  const port = (tcp.address() as AddressInfo).port;
  const proxy = await startProxy(null, { lookup: async () => ['127.0.0.1'], addressGuard: () => false, tunnelPorts: [port] });
  closers.push(() => proxy.close());
  const prep = basicFor(proxy.issueToken('prep'));
  const builder = basicFor(proxy.issueToken('builder'));

  assert.match((await connectVia(proxy, `registry.test:${port}`)).status, / 407 /);
  assert.match((await connectVia(proxy, `registry.test:${port}`, basicFor('1'.repeat(64)))).status, / 407 /);
  assert.match((await connectVia(proxy, `registry.test:${port}`, builder)).status, / 403 /, 'a builder room opens no tunnel');
  assert.match((await connectVia(proxy, `evil.test:${port}`, prep)).status, / 403 /, 'not on the package allowlist');
  assert.match((await connectVia(proxy, `127.0.0.1:${port}`, prep)).status, / 403 /, 'raw IP');
  assert.match((await connectVia(proxy, `[::1]:${port}`, prep)).status, / 403 /, 'malformed target');
  assert.match((await connectVia(proxy, `registry.test:${port + 1 > 65535 ? 1 : port + 1}`, prep)).status, / 403 /, 'port not allowed');
  assert.match((await connectVia(proxy, `registry.test`, prep)).status, / 403 /, 'no port');

  const ok = await connectVia(proxy, `registry.test:${port}`, prep);
  assert.match(ok.status, / 200 /);
  const got = await new Promise<string>((resolve) => { ok.socket.once('data', (d) => resolve(d.toString())); ok.socket.write('ping'); });
  assert.equal(got, 'echo:ping');
  ok.socket.destroy();
  assert.ok(proxy.events.some((e) => e.kind === 'allow' && e.reason === 'package tunnel'));

  // with the real address guard, the same allowlisted name resolving to loopback is refused
  const guarded = await startProxy(null, { lookup: async () => ['127.0.0.1'], tunnelPorts: [port] });
  closers.push(() => guarded.close());
  assert.match((await connectVia(guarded, `registry.test:${port}`, basicFor(guarded.issueToken('prep')))).status, / 403 /);
  assert.ok(guarded.events.some((e) => /forbidden address/.test(e.reason)));
});

test('closing the proxy drops its tokens and open sockets', async () => {
  const up = await startStandIn();
  closers.push(() => up.close());
  const proxy = await startProxy(up);
  const token = proxy.issueToken('builder');
  assert.equal((await call(proxy, { headers: bearer(token) })).status, 200);
  await proxy.close();
  await assert.rejects(call(proxy, { headers: bearer(token) }));
});

// ---------- independent review #3: D5 (model and price) and L5 (body size, slow bodies, the queue) ----------

test('D5: with an allow-list a room cannot pick a model the price pair does not describe; without one nothing is checked (and the cap stays an estimate)', async () => {
  const { proxy, up } = await setup({ allowedModels: ['model-a'] });
  const headers = bearer(proxy.issueToken('builder'));
  assert.equal((await call(proxy, { headers, body: '{"model":"model-a","messages":[]}' })).status, 200);
  const dearer = await call(proxy, { headers, body: '{"model":"model-z","messages":[]}' });
  assert.equal(dearer.status, 403);
  assert.match(dearer.body, /not one the owner allowed/);
  assert.equal((await call(proxy, { headers, body: '{"messages":[]}' })).status, 403, 'no model named');
  assert.equal((await call(proxy, { headers, body: 'not json' })).status, 400);
  assert.equal(up.seen.length, 1, 'only the allowed call reached the upstream');
  const open = await setup({});
  assert.equal((await call(open.proxy, { headers: bearer(open.proxy.issueToken('builder')), body: '{"model":"anything"}' })).status, 200);
});

test('D5: cache-creation tokens are priced above the plain input rate, so the estimate does not under-count them', async () => {
  const usage = { input_tokens: 0, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 0 };
  const { proxy } = await setup({}, () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'm', usage }) }));
  assert.equal((await call(proxy, { headers: bearer(proxy.issueToken('builder')) })).status, 200);
  assert.equal(proxy.spentUsd, 2, '1000 tokens at $1000 per million would be $1 at the plain rate; cache writes use the upper-bound multiplier of 2');
});

test('L5: a body over the cap is refused with 413 and never reaches the upstream', async () => {
  const { proxy, up } = await setup({ maxRequestBytes: 100 });
  const r = await call(proxy, { headers: bearer(proxy.issueToken('builder')), body: JSON.stringify({ model: 'x', pad: 'y'.repeat(500) }) });
  assert.equal(r.status, 413);
  assert.equal(up.seen.length, 0);
});

test('L5: a room that never finishes its body is refused with 408 and does not hold the queue for the next room', async () => {
  const { proxy, up } = await setup({ requestBodyTimeoutMs: 300 });
  const token = proxy.issueToken('builder');
  const slow = new Promise<number>((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'content-length': '1000', ...bearer(token) } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', () => resolve(0));
    req.write('{"model":"x"');
  });
  const fast = await call(proxy, { headers: bearer(token) });
  assert.equal(fast.status, 200, 'the second room is served while the first is still sending');
  assert.equal(await slow, 408);
  assert.equal(up.seen.length, 1);
});
