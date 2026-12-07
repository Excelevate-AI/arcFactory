// `runDemo(io)`: prints the walkthrough as plain text and exits 0 only if every assertion held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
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

test('runDemo reports a crashed scenario on stderr and exits 1', async () => {
  const { io, err } = fakeIo();
  const code = await runDemo(io, async () => { throw new Error('git is not installed'); });
  assert.equal(code, 1);
  assert.equal(err.join(''), 'demo failed: git is not installed\n');
});

test('arcfactory demo runs the real scenario end to end and exits 0', { timeout: 240_000 }, async () => {
  const { io, out } = fakeIo();
  io.clock = { now: () => new Date() };
  const code = await main(['demo'], io);
  const text = out.join('');
  const dir = /Demo directory \(kept for inspection\): (.+)\n/.exec(text)?.[1];
  try {
    assert.equal(code, 0, text.slice(-1500));
    assert.match(text, /RESULT: PASS: all 18 assertions held\./);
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
    assert.match(r.stdout, /RESULT: PASS: all 18 assertions held\./);
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
});
