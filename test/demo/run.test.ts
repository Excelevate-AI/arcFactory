// `runDemo(io)`: prints the walkthrough as plain text and exits 0 only if every assertion held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runDemo } from '../../src/demo/index.ts';
import type { DemoOptions, DemoResult } from '../../src/demo/index.ts';
import { main } from '../../src/cli/main.ts';
import type { Io } from '../../src/cli/io.ts';

function fakeIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    cwd: process.cwd(), env: {}, stdout: { write: (t) => out.push(String(t)) }, stderr: { write: (t) => err.push(String(t)) },
    stdin: { readLine: async () => null }, isTTY: false, clock: { now: () => new Date('2026-12-06T10:00:00.000Z') }, platform: process.platform,
  };
  return { io, out, err };
}

const canned = (over: Partial<DemoResult> = {}) => async (opts: DemoOptions): Promise<DemoResult> => {
  opts.onLine?.('== a section ==');
  opts.onLine?.('[OBSERVED by controller] one observed line');
  return {
    ok: true, dir: '/tmp/arcfactory-demo-x', artifacts: ['/tmp/arcfactory-demo-x/repo/docs/arcfactory/proof/S1-abc1234/proof-packet.md'],
    assertions: [
      { id: 'one', description: 'first claim', ok: true, detail: 'fine' },
      { id: 'two', description: 'second claim', ok: true, detail: 'fine' },
    ], transcript: [], ...over,
  } as unknown as DemoResult;
};

test('runDemo streams the walkthrough, lists the demo dir and artifacts, and exits 0 when every assertion held', async () => {
  const { io, out } = fakeIo();
  const code = await runDemo(io, canned());
  const text = out.join('');
  assert.equal(code, 0);
  assert.match(text, /^== a section ==\n\[OBSERVED by controller\] one observed line\n/);
  assert.match(text, /Demo directory \(kept for inspection\): \/tmp\/arcfactory-demo-x\n/);
  assert.match(text, /Artifacts:\n {2}\/tmp\/arcfactory-demo-x\/repo\/docs\/arcfactory\/proof\/S1-abc1234\/proof-packet\.md\n/);
  assert.match(text, /RESULT: PASS: all 2 assertions held\. This is a demo, not evidence of a V1 release \(Gate 0 has not been run\)\.\n$/);
  assert.equal(text.includes('\u001b['), false, 'no colour or control sequences');
});

test('runDemo prints what failed and exits 1 when an assertion did not hold', async () => {
  const { io, out } = fakeIo();
  const code = await runDemo(io, canned({
    ok: false,
    assertions: [
      { id: 'one', description: 'first claim', ok: true, detail: 'fine' },
      { id: 'two', description: 'second claim', ok: false, detail: 'attempts 4, cap 3' },
    ],
  }));
  const text = out.join('');
  assert.equal(code, 1);
  assert.match(text, /FAILED: two: second claim \(attempts 4, cap 3\)\n/);
  assert.match(text, /RESULT: FAIL: 1 of 2 assertions did not hold\.\n$/);
});

test('runDemo lists the factory-floor checks apart, keeps the walkthrough count, and fails when a floor check does not hold', async () => {
  const floor = { path: '/tmp/arcfactory-demo-x/floor/floor.html', assertions: [{ id: 'floor-a', description: 'a floor claim', ok: true, detail: 'fine' }, { id: 'floor-b', description: 'another floor claim', ok: false, detail: 'broken' }] };
  const { io, out } = fakeIo();
  const code = await runDemo(io, canned({ floor, ok: false }));
  const text = out.join('');
  assert.equal(code, 1);
  assert.match(text, /Factory floor: 1 of 2 floor checks held \(OBSERVED by the harness over the snapshot it wrote; the data it shows are SIMULATED\)\.\n/);
  assert.match(text, /FAILED: floor-b: another floor claim \(broken\)\n/);
  assert.match(text, /RESULT: FAIL: all 2 assertions held, but 1 of 2 floor checks did not hold\.\n$/);
  const ok = fakeIo();
  assert.equal(await runDemo(ok.io, canned({ floor: { ...floor, assertions: [floor.assertions[0]!] } })), 0);
  assert.match(ok.out.join(''), /RESULT: PASS: all 2 assertions held\./, 'the walkthrough count is not changed by the floor checks');
});

test('runDemo reports a crashed scenario on stderr and exits 1', async () => {
  const { io, err } = fakeIo();
  const code = await runDemo(io, async () => { throw new Error('git is not installed'); });
  assert.equal(code, 1);
  assert.equal(err.join(''), 'demo failed: git is not installed\n');
});

test('--open hands the factory-floor snapshot to the injected opener; without the flag nothing is ever opened', async () => {
  const floor = { path: '/tmp/arcfactory-demo-x/floor/floor.html', assertions: [] };
  const opened: string[] = [];
  const a = fakeIo();
  a.io.openBrowser = async (t) => { opened.push(t); return true; };
  assert.equal(await runDemo(a.io, canned({ floor }), {}), 0);
  assert.equal(await runDemo(a.io, canned({ floor }), { open: false }), 0);
  assert.deepEqual(opened, [], 'the opener must not be called without --open');
  assert.equal(await runDemo(a.io, canned({ floor }), { open: true }), 0);
  assert.deepEqual(opened, [floor.path]);
});

test('--open prints the path to open by hand when no browser starts, and says so when the demo wrote no page', async () => {
  const floor = { path: '/tmp/arcfactory-demo-x/floor/floor.html', assertions: [] };
  const a = fakeIo();
  a.io.openBrowser = async () => false;
  assert.equal(await runDemo(a.io, canned({ floor }), { open: true }), 0);
  assert.match(a.out.join(''), /Could not open a browser\. Open this yourself: \/tmp\/arcfactory-demo-x\/floor\/floor\.html\n/);
  const b = fakeIo();
  b.io.openBrowser = async () => { throw new Error('must not be called'); };
  assert.equal(await runDemo(b.io, canned(), { open: true }), 0);
  assert.match(b.out.join(''), /--open: the demo wrote no factory-floor page, so there is nothing to open\./);
});

test('arcfactory demo --open runs the real scenario and opens only the snapshot it wrote; a bad flag is a usage error', { timeout: 240_000 }, async () => {
  const bad = fakeIo();
  assert.equal(await main(['demo', '--bogus'], bad.io), 3);
  assert.match(bad.err.join(''), /usage: arcfactory demo \[--open\]/);
  const { io, out } = fakeIo();
  io.clock = { now: () => new Date() };
  const opened: string[] = [];
  io.openBrowser = async (t) => { opened.push(t); return true; };
  const code = await main(['demo', '--open'], io);
  const text = out.join('');
  const dir = /Demo directory \(kept for inspection\): (.+)\n/.exec(text)?.[1];
  try {
    assert.equal(code, 0, text.slice(-1500));
    assert.equal(opened.length, 1);
    assert.match(opened[0]!, /floor[\\/]floor\.html$/);
    assert.ok(existsSync(opened[0]!));
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
});

test('arcfactory demo runs the real scenario end to end and exits 0', { timeout: 240_000 }, async () => {
  const { io, out } = fakeIo();
  io.clock = { now: () => new Date() };
  const code = await main(['demo'], io);
  const text = out.join('');
  const dir = /Demo directory \(kept for inspection\): (.+)\n/.exec(text)?.[1];
  try {
    assert.equal(code, 0, text.slice(-1500));
    assert.match(text, /RESULT: PASS: all 19 assertions held\./);
    assert.match(text, /Factory floor: 6 of 6 floor checks held/);
    const snapshot = /^ {2}(.+floor[\\/]floor\.html)$/m.exec(text)?.[1];
    assert.ok(snapshot && existsSync(snapshot), 'the floor snapshot is among the artifacts and exists');
    assert.match(readFileSync(snapshot, 'utf8'), /SIMULATED DEMO DATA/);
    assert.match(text, /\[SIMULATED role output\] checker finding F-1 on candidate [0-9a-f]{7}: searchExcerpts returns an excerpt of another team's document\n/);
    assert.match(text, /\[OBSERVED by controller\] child process hard-killed \(exit 137\)/);
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
});

test('the demo does not depend on `node` being on PATH: its checks run with the node that runs the demo', { timeout: 240_000 }, () => {
  const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim();
  const gitDir = dirname(gitPath);
  if (existsSync(join(gitDir, process.platform === 'win32' ? 'node.exe' : 'node'))) return; // node lives beside git here: PATH cannot be made node-free
  const env = { ...process.env, PATH: gitDir, Path: gitDir };
  const r = spawnSync(process.execPath, [join(process.cwd(), 'bin', 'arcfactory.mjs'), 'demo'], { env, encoding: 'utf8' });
  const dir = /Demo directory \(kept for inspection\): (.+)\n/.exec(r.stdout)?.[1];
  try {
    assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr);
    assert.match(r.stdout, /RESULT: PASS: all 19 assertions held\./);
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
});
