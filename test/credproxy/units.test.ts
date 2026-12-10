import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isForbiddenAddress } from '../../src/credproxy/address-guard.ts';
import { UsageMeter } from '../../src/credproxy/meter.ts';
import { DEFAULT_ROUTES, matchRoute } from '../../src/credproxy/routes.ts';
import { candidateTokens, TokenStore } from '../../src/credproxy/tokens.ts';
import { CredProxyError } from '../../src/credproxy/types.ts';

test('the address guard forbids everything that is not a public unicast address, including IPv4 hidden inside IPv6', () => {
  const forbidden = [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.1', '192.0.2.1', '192.168.0.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::', '::1', '64:ff9b::1', '100::1', '2001:db8::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:169.254.169.254', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::FFFF:127.0.0.1', '::ffff:0:0',
    '', 'not-an-ip', '1.2.3', '1.2.3.4.5', '999.1.1.1', '0x7f.1', '2130706433', '127.1', '[::1]', 'localhost',
  ];
  for (const ip of forbidden) assert.equal(isForbiddenAddress(ip), true, ip);
  const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '169.253.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808'];
  for (const ip of allowed) assert.equal(isForbiddenAddress(ip), false, ip);
});

test('the token store: expiry is exact, revoke and clear work, and only a digest of a token is kept', () => {
  let now = 0;
  const store = new TokenStore(() => now, 1000);
  const t = store.issue('builder');
  assert.equal(store.roleOf([t]), 'builder');
  now = 999;
  assert.equal(store.roleOf([t]), 'builder');
  now = 1000;
  assert.equal(store.roleOf([t]), undefined);
  const p = store.issue('prep', 50);
  assert.equal(store.roleOf(['x', 'not hex', p]), 'prep', 'the first live candidate wins');
  store.revoke(p);
  assert.equal(store.roleOf([p]), undefined);
  const q = store.issue('examiner');
  store.clear();
  assert.equal(store.roleOf([q]), undefined);
  const r = store.issue('builder');
  assert.ok(!JSON.stringify([...(store as unknown as { entries: Map<string, unknown> }).entries.keys()]).includes(r), 'the map is keyed by a digest, not the token');
  assert.throws(() => store.issue('builder', 0), CredProxyError);
  assert.throws(() => new TokenStore().issue('builder', 2 ** 40), CredProxyError);
});

test('candidate tokens are read from the proxy and API-key headers, in every accepted spelling', () => {
  const t = 'a'.repeat(64);
  assert.deepEqual(candidateTokens({ 'proxy-authorization': `Bearer ${t}` }), [t]);
  assert.deepEqual(candidateTokens({ 'proxy-authorization': `Basic ${Buffer.from(`user:${t}`).toString('base64')}` }), [t]);
  assert.deepEqual(candidateTokens({ authorization: `bearer ${t}` }), [t]);
  assert.deepEqual(candidateTokens({ 'x-api-key': t }), [t]);
  assert.deepEqual(candidateTokens({}), []);
  assert.deepEqual(candidateTokens({ authorization: 'Bearer' }), []);
  assert.deepEqual(candidateTokens({ 'proxy-authorization': 'Basic !!!' }), []);
});

test('routes: an exact method and path, an optional simple query, nothing else', () => {
  assert.equal(matchRoute('POST', '/v1/messages', DEFAULT_ROUTES)?.billable, true);
  assert.equal(matchRoute('POST', '/v1/messages/count_tokens', DEFAULT_ROUTES)?.billable, false);
  assert.equal(matchRoute('POST', '/v1/messages?beta=true&x=1', DEFAULT_ROUTES)?.path, '/v1/messages');
  for (const [m, p] of [['GET', '/v1/messages'], [undefined, '/v1/messages'], ['POST', '/v1/message'], ['POST', '/v1/messages//'], ['POST', '/v1/messages?a=%41'], ['POST', '/v1/messages?a=b;c'], ['POST', '/v1/..%2fmessages'], ['POST', '/V1/messages']] as const) {
    assert.equal(matchRoute(m, p, DEFAULT_ROUTES), null, `${m} ${p}`);
  }
  const custom = [{ method: 'GET' as const, path: '/v1/models', billable: false }];
  assert.equal(matchRoute('GET', '/v1/models', custom)?.path, '/v1/models');
  assert.equal(matchRoute('POST', '/v1/messages', custom), null, 'a custom route list replaces the default');
});

test('the usage meter reads JSON and event streams, takes the largest cumulative value, and returns null when there is nothing to read', () => {
  const json = new UsageMeter('application/json');
  json.push(Buffer.from('{"usage":{"input_tokens":5,'));
  json.push(Buffer.from('"output_tokens":7,"cache_read_input_tokens":3}}'));
  assert.deepEqual(json.finish(), { input_tokens: 5, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 3 });
  const sse = new UsageMeter('text/event-stream; charset=utf-8');
  sse.push(Buffer.from('data: {"type":"message_start","message":{"usage":{"input_tokens":9,"output_tokens":1}}}\r\n\r\ndata: {"type":"message_delta","usa'));
  sse.push(Buffer.from('ge":{"output_tokens":40}}\r\n\r\ndata: [keepalive]\n\ndata: {"usage":{"output_tokens":12}}'));
  assert.deepEqual(sse.finish(), { input_tokens: 9, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
  for (const body of ['', 'not json', '{}', '{"usage":null}', '{"usage":{"input_tokens":-1,"output_tokens":"x"}}']) {
    const m = new UsageMeter('application/json');
    m.push(Buffer.from(body));
    assert.equal(m.finish(), null, body);
  }
  const big = new UsageMeter('application/json');
  big.push(Buffer.alloc(17 * 1024 * 1024, 0x20));
  assert.equal(big.finish(), null, 'a body too large to read is unmetered');
});
