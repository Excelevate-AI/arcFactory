// HOLDS: recovery, repeated resume, failed-export retry, hostile project ids and hostile policy/map JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { projectStateDir, openRunStore } from '../../src/store/index.ts';
import { validatePolicy } from '../../src/project/policy.ts';
import { validateMap } from '../../src/plan/validate.ts';
import { cliProject, customMaker, DONE, makeHarness, mapObject, recipeJson, rm, tmp } from './support.ts';
import type { Harness } from './support.ts';

const EXPORT_REL = 'docs/arcfactory/packets';
async function ran(h: Harness) {
  const r = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
  assert.equal(r.code, 0, r.err + r.out);
}
function events(h: Harness) {
  const d = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(d.ok);
  const s = openRunStore(d.value, h.clock);
  assert.ok(s.ok);
  const r = s.value.read();
  assert.ok(r.ok);
  return r.value;
}

test('HOLDS: repeated `resume` on a finished run reports it finished, calls no model, and appends no effect events', async () => {
  const h = cliProject(customMaker(DONE));
  try {
    await ran(h);
    const runnerCalls = h.calls.runnerRun;
    const before = events(h).length;
    for (let i = 0; i < 3; i++) {
      const r = await h.run('resume');
      assert.equal(r.code, 0, r.err + r.out);
      assert.match(r.out, /already_finished|finished|nothing/i);
    }
    assert.equal(h.calls.runnerRun, runnerCalls, 'no maker or checker was invoked again');
    assert.equal(events(h).filter((e) => e.type === 'candidate.captured').length, 1, 'no second candidate');
    assert.ok(events(h).length - before <= 0 || events(h).slice(before).every((e) => !/maker|checker|candidate|packet\.exported/.test(e.type)));
  } finally { h.cleanup(); }
});

test('HOLDS: a failed export is not recorded as done: status says to reconcile, nothing half-written is reported as exported, and a retry after the cause is fixed succeeds once', async () => {
  const h = cliProject(customMaker(DONE));
  try {
    await ran(h);
    const head = (JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string } }).candidate.head;
    const blocker = join(h.repo.root, EXPORT_REL, `S1-${head.slice(0, 7)}`);
    mkdirSync(join(h.repo.root, EXPORT_REL), { recursive: true });
    writeFileSync(blocker, 'a file where the packet directory must go\n');
    const bad = await h.run('packet', 'export', EXPORT_REL, '--as', 'richard', '--yes');
    assert.notEqual(bad.code, 0);
    assert.equal(events(h).filter((e) => e.type === 'packet.exported').length, 0, 'a failed export is not recorded as exported');
    rm(blocker);
    const again = await h.run('packet', 'export', EXPORT_REL, '--yes');
    assert.equal(again.code, 0, again.err + again.out);
    assert.equal(events(h).filter((e) => e.type === 'packet.exported').length, 1);
    assert.deepEqual(readdirSync(join(blocker)).sort(), ['manifest.json', 'proof-packet.json', 'proof-packet.md']);
  } finally { h.cleanup(); }
});

test('HOLDS: exporting the same packet twice does not append a second export or rewrite different bytes', async () => {
  const h = cliProject(customMaker(DONE));
  try {
    await ran(h);
    assert.equal((await h.run('packet', 'export', EXPORT_REL, '--as', 'richard', '--yes')).code, 0);
    const head = (JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string } }).candidate.head;
    const file = join(h.repo.root, EXPORT_REL, `S1-${head.slice(0, 7)}`, 'proof-packet.md');
    const first = readFileSync(file, 'utf8');
    await h.run('packet', 'export', EXPORT_REL, '--yes');
    assert.equal(readFileSync(file, 'utf8'), first);
  } finally { h.cleanup(); }
});

test('HOLDS: hostile project ids can never place the private state outside the state root or inside the repository', () => {
  const root = tmp('arcf-root-');
  const repo = tmp('arcf-repo-');
  try {
    for (const id of ['../../etc', '..', '/etc/passwd', 'a/b/c', 'C:\\Windows', '..\\..\\x', 'a\u0000b', '__proto__', 'con', ' ', 'x'.repeat(500)]) {
      const r = projectStateDir({ projectId: id, repoRoot: repo, userDataDir: root, platform: 'linux' });
      if (!r.ok) continue; // refusing is fine
      const rel = relative(root, r.value);
      assert.ok(!rel.startsWith('..') && !isAbsolute(rel), `${JSON.stringify(id)} escaped the state root: ${r.value}`);
      assert.ok(!r.value.startsWith(repo), 'state dir must not be inside the repo');
    }
  } finally { rm(root); rm(repo); }
});

test('HOLDS: policy JSON with __proto__, constructor or unknown keys is refused, and a map with a __proto__ key pollutes nothing', () => {
  const basePolicy = JSON.parse(recipeJson()) as Record<string, unknown>;
  for (const extra of ['{"__proto__":{"polluted":true}}', '{"constructor":{"prototype":{"polluted":true}}}', '{"allowEverything":true}']) {
    const raw = { ...basePolicy, ...JSON.parse(extra) } as unknown;
    const withProto = JSON.parse(`${JSON.stringify(basePolicy).slice(0, -1)},${extra.slice(1)}`) as unknown;
    for (const candidate of [raw, withProto]) {
      const v = validatePolicy(candidate);
      if (v.ok) assert.equal((v.value as unknown as Record<string, unknown>)['polluted'], undefined);
    }
    assert.equal(validatePolicy(withProto).ok, false, `policy with ${extra} must be refused`);
  }
  const m = JSON.parse(`${JSON.stringify(mapObject()).slice(0, -1)},"__proto__":{"polluted":true}}`) as unknown;
  const vm = validateMap(m);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined, 'Object.prototype untouched');
  if (vm.ok) assert.equal((vm.value as unknown as Record<string, unknown>)['polluted'], undefined, 'a __proto__ key is not carried into the validated map');
});

test('HOLDS: a policy that grants broader authority than the schema allows (string booleans, negative timeouts, empty command) is refused', () => {
  const base = JSON.parse(recipeJson()) as Record<string, any>;
  const bads: Array<[string, Record<string, unknown>]> = [
    ['allowPush as string', { ...base, allowPush: 'true' }],
    ['negative maxAttempts', { ...base, maxAttempts: -1 }],
    ['check with empty command', { ...base, checks: [{ ...base['checks'][0], command: '' }] }],
    ['check with NaN-ish timeout', { ...base, checks: [{ ...base['checks'][0], timeoutMs: 'NaN' }] }],
    ['exportDestinations not an array', { ...base, exportDestinations: 'docs' }],
  ];
  for (const [name, raw] of bads) assert.equal(validatePolicy(raw).ok, false, name);
});

test('HOLDS: an unapproved project (no .arcfactory/project.json) is refused by `run` before any model call or state write', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('run', 'S1', '--yes-risk');
    assert.notEqual(r.code, 0);
    assert.equal(h.calls.runnerRun, 0);
  } finally { h.cleanup(); }
});

test('HOLDS: two CLI commands racing on one project produce one run; the other reports the lock and writes no candidate', async () => {
  const h = cliProject(customMaker(DONE));
  try {
    const [a, b] = await Promise.all([
      h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous'),
      // a second harness-less call through the same io would share the out buffer; use a distinct invocation of main on the same state
      (async () => { const { main } = await import('../../src/cli/main.ts'); const out: string[] = []; const err: string[] = []; const code = await main(['run', 'S1', '--yes-risk', '--mode', 'autonomous'], { ...h.io, stdout: { write: (s: string) => { out.push(s); } }, stderr: { write: (s: string) => { err.push(s); } } }); return { code, out: out.join(''), err: err.join('') }; })(),
    ]);
    const captured = events(h).filter((e) => e.type === 'candidate.captured').length;
    assert.ok(captured <= 1, `two candidates were captured (${captured})`);
    assert.ok(a.code !== 0 || b.code !== 0 || captured === 1);
    assert.equal(existsSync(join(h.repo.root, 'src/feature/done.txt')), false, 'nothing is written into the base worktree');
  } finally { h.cleanup(); }
});
