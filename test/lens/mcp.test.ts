// The lens MCP server: protocol behaviour in memory, over the CLI's stdin/stdout seam, and as a real spawned process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotTree } from '../../src/boundary/fixture.ts';
import { loadIndex } from '../../src/lens/load.ts';
import { createLensServer, MAX_LINE_CHARS, serveLines, SUPPORTED_PROTOCOLS, TOOL_NAMES, TOOLS } from '../../src/lens/mcp.ts';
import { makeHarness } from '../cli/helpers.ts';
import { makeRepo } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { fixture, TS_PROJECT } from './helpers.ts';
import type { Fixture } from './helpers.ts';

type Rsp = { jsonrpc: string; id: unknown; result?: any; error?: { code: number; message: string } };

function server(f: Fixture, over: { now?: () => number; refreshMs?: number } = {}) {
  const s = createLensServer({ root: f.root, load: () => loadIndex(f.root, null), ...over });
  const rpc = (method: string, params?: unknown, id: unknown = 1): Rsp => JSON.parse(s.handle(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }))!);
  const call = (name: string, args: unknown = {}): Rsp => rpc('tools/call', { name, arguments: args });
  return { s, rpc, call };
}
const answer = (r: Rsp): any => JSON.parse(r.result.content[0].text);

test('initialize answers with the server identity, tools capability and the advisory read-only instructions; the protocol version is negotiated', () => {
  const f = fixture(TS_PROJECT);
  try {
    const { rpc } = server(f);
    const r = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(r.jsonrpc, '2.0');
    assert.equal(r.id, 1);
    assert.equal(r.result.protocolVersion, '2024-11-05');
    assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
    assert.equal(r.result.serverInfo.name, 'arcfactory-lens');
    assert.match(r.result.instructions, /ADVISORY/);
    assert.match(r.result.instructions, /Read-only/);
    assert.equal(rpc('initialize', { protocolVersion: '1999-01-01' }).result.protocolVersion, SUPPORTED_PROTOCOLS[0]);
    assert.equal(rpc('initialize').result.protocolVersion, SUPPORTED_PROTOCOLS[0]);
  } finally { f.cleanup(); }
});

test('notifications get no response; ping answers {}; ids of both kinds are echoed', () => {
  const f = fixture(TS_PROJECT);
  try {
    const { s, rpc } = server(f);
    assert.equal(s.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), null);
    assert.equal(s.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })), null);
    assert.equal(s.handle(JSON.stringify({ jsonrpc: '2.0', method: 'no/such/notification' })), null, 'an unknown notification is ignored, not answered');
    assert.deepEqual(rpc('ping').result, {});
    assert.equal(rpc('ping', undefined, 'abc').id, 'abc');
    assert.equal(rpc('ping', undefined, 0).id, 0);
  } finally { f.cleanup(); }
});

test('tools/list is exactly the five read-only tools, each annotated read-only and closed to extra arguments', () => {
  const f = fixture(TS_PROJECT);
  try {
    const { rpc } = server(f);
    const tools = rpc('tools/list').result.tools as Array<{ name: string; description: string; inputSchema: any; annotations: any }>;
    assert.deepEqual(tools.map((t) => t.name), ['lens_find', 'lens_users', 'lens_blast', 'lens_route', 'lens_coverage']);
    assert.deepEqual([...TOOL_NAMES], tools.map((t) => t.name));
    for (const t of tools) {
      assert.deepEqual(t.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, t.name);
      assert.equal(t.inputSchema.type, 'object');
      assert.equal(t.inputSchema.additionalProperties, false, t.name);
      assert.match(t.description, /\S/);
    }
    assert.deepEqual(TOOLS.map((t) => t.name), tools.map((t) => t.name));
    assert.ok(!tools.some((t) => /write|build|save|approve|run|exec|delete/i.test(t.name)), 'no verb that changes anything');
  } finally { f.cleanup(); }
});

test('each tool answers with advisory text, coverage and an index note, as text content and as structured content', () => {
  const f = fixture({ ...TS_PROJECT, 'svc/main.go': 'package main\n' });
  try {
    const { call } = server(f);
    const find = call('lens_find', { name: 'helper' });
    assert.equal(find.result.isError, false);
    assert.deepEqual(find.result.structuredContent, answer(find));
    const a = answer(find);
    assert.equal(a.tool, 'find');
    assert.match(a.advisory, /^ADVISORY: .*not a boundary and not evidence for any gate/);
    assert.deepEqual(a.symbols.map((d: any) => d.path), ['src/util.ts']);
    assert.deepEqual(a.coverage.notIndexed, [{ language: 'Go', files: 1 }]);
    assert.equal(a.index.saved, 'none');
    const users = answer(call('lens_users', { target: 'alpha' }));
    assert.deepEqual(users.importers.map((i: any) => i.path), ['src/app.ts', 'src/lib/index.ts']);
    const blast = answer(call('lens_blast', { file: 'src/lib/a.ts', depth: 2 }));
    assert.deepEqual(blast.levels.map((l: any) => l.count), [1, 1]);
    assert.equal(blast.depthLimited, true);
    const route = answer(call('lens_route', { from: 'test/app.test.ts', to: 'src/lib/a.ts' }));
    assert.deepEqual(route.path, ['test/app.test.ts', 'src/app.ts', 'src/lib/index.ts', 'src/lib/a.ts']);
    const cov = answer(call('lens_coverage'));
    assert.ok(cov.limits.length >= 5 && cov.limits.some((l: string) => /Python/.test(l)));
    assert.equal(cov.coverage.filesIndexed, 6);
    for (const x of [find, call('lens_users', { target: 'alpha' }), call('lens_coverage')]) assert.ok(answer(x).coverage.indexed.length > 0);
  } finally { f.cleanup(); }
});

test('ambiguity and no-match are answers, not errors; the candidates are listed', () => {
  const f = fixture({ 'a.ts': 'export function dup() {}\n', 'b.ts': 'export function dup() {}\n' });
  try {
    const { call } = server(f);
    const amb = call('lens_users', { target: 'dup' });
    assert.equal(amb.result.isError, false);
    assert.equal(answer(amb).status, 'ambiguous');
    assert.deepEqual(answer(amb).candidates.map((c: any) => c.path), ['a.ts', 'b.ts']);
    const none = call('lens_blast', { file: 'nope.ts' });
    assert.equal(none.result.isError, false);
    assert.equal(answer(none).status, 'none');
    assert.equal(answer(call('lens_route', { from: 'a.ts', to: 'b.ts' })).message, 'no static route found');
  } finally { f.cleanup(); }
});

test('paths are confined to the repository root: traversal, outside absolute paths, drive letters, UNC and control characters are refused as tool errors', () => {
  const f = fixture(TS_PROJECT);
  try {
    const { call } = server(f);
    const bad = ['../secret.ts', '../../etc/passwd', 'src/../../x.ts', '/etc/passwd', 'C:\\Windows\\win.ini', 'c:/x.ts', '\\\\server\\share\\a.ts', '//server/share/a.ts', '\\\\?\\C:\\x', 'src/a.ts\u0000.png', 'a\nb', '..', 'src/x:stream'];
    for (const p of bad) {
      for (const [tool, args] of [['lens_find', { name: p }], ['lens_users', { target: p }], ['lens_blast', { file: p }], ['lens_route', { from: p, to: 'src/app.ts' }], ['lens_route', { from: 'src/app.ts', to: p }]] as const) {
        const r = call(tool, args);
        assert.equal(r.result.isError, true, `${tool} ${JSON.stringify(p)}`);
        assert.equal(answer(r).status, 'refused', `${tool} ${JSON.stringify(p)}`);
      }
    }
    // an absolute path INSIDE the root is the same as the relative one
    const abs = join(f.root, 'src', 'util.ts');
    assert.deepEqual(answer(call('lens_blast', { file: abs })).root, 'src/util.ts');
    assert.equal(answer(call('lens_users', { target: `${abs}#helper` })).target.def.name, 'helper');
  } finally { f.cleanup(); }
});

test('bad requests are protocol errors with the right codes; bad arguments are tool errors; nothing throws out of the server', () => {
  const f = fixture(TS_PROJECT);
  try {
    const { s, rpc, call } = server(f);
    const parse = JSON.parse(s.handle('{not json')!) as Rsp;
    assert.deepEqual([parse.id, parse.error!.code], [null, -32700]);
    assert.equal((JSON.parse(s.handle('[{"jsonrpc":"2.0","id":1,"method":"ping"}]')!) as Rsp).error!.code, -32600, 'batches are refused');
    assert.equal((JSON.parse(s.handle('"hello"')!) as Rsp).error!.code, -32600);
    assert.equal((JSON.parse(s.handle('{"jsonrpc":"1.0","id":1,"method":"ping"}')!) as Rsp).error!.code, -32600);
    assert.equal((JSON.parse(s.handle('{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}')!) as Rsp).error!.code, -32600);
    assert.equal(rpc('nope/method').error!.code, -32601);
    assert.equal(rpc('tools/call', { name: 'lens_write', arguments: {} }).error!.code, -32602);
    assert.equal(rpc('tools/call', { name: 'build', arguments: {} }).error!.code, -32602);
    assert.equal(rpc('tools/call', {}).error!.code, -32602);
    assert.equal(rpc('tools/call', { name: 'lens_find', arguments: [] }).error!.code, -32602);
    for (const [name, args] of [['lens_find', {}], ['lens_find', { name: 5 }], ['lens_find', { name: '' }], ['lens_find', { name: 'x', extra: 1 }], ['lens_blast', { file: 'a', depth: 0 }], ['lens_blast', { file: 'a', depth: 1.5 }], ['lens_users', { target: 'a', limit: 5000 }], ['lens_route', { from: 'a' }], ['lens_coverage', { x: 1 }]] as const) {
      const r = call(name, args);
      assert.equal(r.result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(r.result.content[0].text, /^(unknown argument|lens_\w+ needs|lens_blast: depth|lens_users)/);
    }
  } finally { f.cleanup(); }
});

test('the index is refreshed at most every refreshMs: an edit shows up after the interval, not before; the clock is injected', () => {
  const f = fixture(TS_PROJECT);
  try {
    let t = 1000;
    const { call } = server(f, { now: () => t, refreshMs: 500 });
    assert.equal(answer(call('lens_find', { name: 'fresh' })).symbols.length, 0);
    f.write('src/fresh.ts', 'export function fresh() {}\n');
    t += 100;
    assert.equal(answer(call('lens_find', { name: 'fresh' })).symbols.length, 0, 'inside the interval the snapshot is reused');
    t += 500;
    assert.equal(answer(call('lens_find', { name: 'fresh' })).symbols.length, 1);
  } finally { f.cleanup(); }
});

test('serveLines: one response line per request line in order, notifications and blank lines silent, CRLF accepted, an oversize line refused', async () => {
  const f = fixture(TS_PROJECT);
  try {
    const { s } = server(f);
    const lines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\r',
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), '', '   ',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      'x'.repeat(MAX_LINE_CHARS + 1),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lens_find', arguments: { name: 'alpha' } } }),
    ];
    const out: string[] = [];
    await serveLines(s, async () => lines.shift() ?? null, (t) => out.push(t));
    assert.ok(out.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n')), 'one JSON message per line');
    const msgs = out.map((l) => JSON.parse(l) as Rsp);
    assert.deepEqual(msgs.map((m) => m.id), [1, 2, null, 3]);
    assert.equal(msgs[2]!.error!.code, -32600);
    assert.equal(msgs[3]!.result.isError, false);
  } finally { f.cleanup(); }
});

test('through the CLI seam: `lens mcp` serves the lines on stdin, writes only protocol lines, and changes nothing on disk', async () => {
  const h = makeHarness({ key: false, files: TS_PROJECT });
  try {
    const before = { repo: snapshotTree(h.repo.root).digest, state: snapshotTree(h.stateRoot).digest };
    h.answers.push(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lens_blast', arguments: { file: 'src/util.ts' } } }),
    );
    const r = await h.run('lens', 'mcp');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const msgs = r.out.trimEnd().split('\n').map((l) => JSON.parse(l) as Rsp);
    assert.deepEqual(msgs.map((m) => m.id), [1, 2]);
    assert.deepEqual(answer(msgs[1]!).levels.map((l: any) => l.files), [['src/app.ts'], ['test/app.test.ts']]);
    assert.equal(snapshotTree(h.repo.root).digest, before.repo);
    assert.equal(snapshotTree(h.stateRoot).digest, before.state, 'no index and no state directory was written');
    assert.deepEqual(h.calls, { runnerFactory: 0, runnerRun: 0, fetch: 0 });
  } finally { h.cleanup(); }
});

test('with a saved index the server reads it from disk (and still writes nothing)', async () => {
  const h = makeHarness({ key: false, files: TS_PROJECT });
  try {
    assert.equal((await h.run('lens', 'build')).code, 0);
    const before = snapshotTree(h.stateRoot).digest;
    h.answers.push(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lens_coverage', arguments: {} } }));
    const r = await h.run('lens', 'mcp');
    assert.equal(answer(JSON.parse(r.out) as Rsp).index.saved, 'current');
    assert.equal(snapshotTree(h.stateRoot).digest, before);
  } finally { h.cleanup(); }
});

test('as a real process: only JSON-RPC lines on stdout, nothing on stderr, exit 0 at end of input, and the repository and state are untouched', async () => {
  const repo = makeRepo(TS_PROJECT);
  const state = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-lens-mcp-state-')));
  try {
    const before = { repo: snapshotTree(repo.root).digest, state: snapshotTree(state).digest };
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', '..', 'bin', 'arcfactory.mjs'), 'lens', 'mcp'], {
      cwd: repo.root, env: { PATH: process.env['PATH'], HOME: state, XDG_STATE_HOME: state, LOCALAPPDATA: state, SYSTEMROOT: process.env['SYSTEMROOT'] }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    const closed = new Promise<number | null>((res) => child.on('close', (c) => res(c)));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\r\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lens_find', arguments: { name: 'main' } } })}\n`);
    child.stdin.write('not json\n');
    child.stdin.end();
    const code = await closed;
    clearTimeout(timer);
    assert.equal(code, 0);
    assert.equal(err, '');
    const msgs = out.trimEnd().split('\n').map((l) => JSON.parse(l) as Rsp);
    assert.deepEqual(msgs.map((m) => m.id), [1, 2, 3, null]);
    assert.ok(msgs.every((m) => m.jsonrpc === '2.0'));
    assert.equal(msgs[1]!.result.tools.length, 5);
    assert.deepEqual(answer(msgs[2]!).symbols.map((d: any) => d.path), ['src/app.ts']);
    assert.equal(msgs[3]!.error!.code, -32700);
    assert.equal(snapshotTree(repo.root).digest, before.repo);
    assert.equal(snapshotTree(state).digest, before.state);
  } finally { repo.cleanup(); rmRetry(state); }
});
