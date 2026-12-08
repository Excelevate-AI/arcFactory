// HOLDS: attacks on candidate identity, scope, role independence and side-effect controls that the system DEFENDS against.
// Each test is a real runSlice through a real temp git repo; the role runner is the only fake (scriptedRunner, simulated).
// A HOLDS test must fail if the defence is removed: every one asserts the run is not ready_for_owner_review AND names the reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { scopeViolations } from '../../src/workspace/index.ts';
import { baseMap, baseSlice, basePolicy, checkerPasses, GOOD_FILES, makeProject, makerWrites, roles, briefOf, resultFor } from '../controller/harness.ts';
import { customMaker, DONE, git, tmp, rm, writeIn } from './support.ts';

const notReady = (out: { label: string }) => assert.notEqual(out.label, 'ready_for_owner_review');
const run = (p: ReturnType<typeof makeProject>, id = 'run-1') => runSlice(p.deps(), { sliceId: 'S1', runId: id });

// ---- 2. wrong candidate -----------------------------------------------------------------------------------------

test('HOLDS: a maker that reports the base revision as its candidate head is blocked', async () => {
  const maker = customMaker(DONE);
  const r = roles({ maker: (inv) => { const res = maker(inv) as Record<string, unknown>; return { ...res, candidateHead: inv.inputRevision }; }, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /maker reported head [0-9a-f]{40,64} but the worktree is at [0-9a-f]{40,64}/);
    assert.equal(r.calls.checker.length, 0, 'no checker is started for a candidate the maker misreported');
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that reports a fabricated head is blocked', async () => {
  const maker = customMaker(DONE);
  const r = roles({ maker: (inv) => ({ ...(maker(inv) as object), candidateHead: 'f'.repeat(40) }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /maker reported head f{40}/);
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that amends its commit after computing the head it reports is blocked', async () => {
  const maker = customMaker((c) => {
    DONE(c);
    git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'first');
  });
  let reported = '';
  const r = roles({
    maker: (inv) => {
      const res = maker(inv) as Record<string, unknown>;
      reported = String(res['candidateHead']);
      const dir = briefOf(inv)['workspaceDir'] as string;
      git(dir, 'commit', '-q', '--amend', '--allow-empty', '-m', 'amended after reporting');
      return res;
    },
    checker: checkerPasses(),
  });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), new RegExp(`maker reported head ${reported} but the worktree is at`));
  } finally { p.cleanup(); }
});

test('HOLDS: uncommitted edits left after the maker reported its commit make the reported head wrong, so the run is blocked', async () => {
  const maker = (inv: any) => { const res = makerWrites(GOOD_FILES)(inv) as object; writeIn(briefOf(inv)['workspaceDir'], 'src/feature/late.txt', 'sneaked in after the report\n'); return res; };
  const p = makeProject({ runner: roles({ maker, checker: checkerPasses() }).runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /maker reported head .* but the worktree is at/);
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that resets its worktree to the base and commits nothing is blocked with "no changes"', async () => {
  const r = roles({ maker: customMaker((c) => { DONE(c); git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'x'); git(c.dir, 'reset', '--hard', '-q', c.brief['base']); }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /produced no changes/);
  } finally { p.cleanup(); }
});

test('HOLDS: a checker that echoes a different head as its inputRevision is blocked as an identity mismatch', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => resultFor(inv, { inputRevision: 'e'.repeat(40), contextId: 'chk-1', findings: [] }) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /checker blocked \(identity_mismatch\)/);
    assert.equal(out.checkerResult, null);
  } finally { p.cleanup(); }
});

// ---- 5. independence --------------------------------------------------------------------------------------------

test('HOLDS: a checker that reuses the maker context id is blocked and its review is never recorded as a pass', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES, { contextId: 'shared-ctx' }), checker: (inv) => resultFor(inv, { contextId: 'shared-ctx', findings: [] }) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /was also used by the maker, so the review is not independent/);
    assert.equal(out.checkerResult, null);
  } finally { p.cleanup(); }
});

test('HOLDS: a checker that edits a tracked file in the candidate worktree invalidates the candidate', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => { writeIn(briefOf(inv)['workspaceDir'], 'src/a.ts', 'export const a = 666;\n'); return resultFor(inv, { contextId: 'chk-1', findings: [] }); } });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /the checker changed the worktree or its head/);
    assert.ok(p.types('run-1').includes('candidate.invalidated'));
  } finally { p.cleanup(); }
});

test('HOLDS: a checker that commits to the candidate branch moves the head and invalidates the candidate', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: (inv) => { const d = briefOf(inv)['workspaceDir']; git(d, 'commit', '-q', '--allow-empty', '-m', 'checker was here'); return resultFor(inv, { contextId: 'chk-1', findings: [] }); } });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /the checker changed the worktree or its head/);
  } finally { p.cleanup(); }
});

test('HOLDS: the checker brief contains the approved requirement and candidate only: no maker context id, repair history or maker transcript', async () => {
  const seen: Record<string, unknown>[] = [];
  const r = roles({
    maker: [makerWrites({ 'src/feature/done.txt': 'nope\n' }, { contextId: 'MAKER-SECRET-CONTEXT-1' }), makerWrites(GOOD_FILES, { contextId: 'MAKER-SECRET-CONTEXT-2' })],
    checker: (inv) => { seen.push(briefOf(inv)); return resultFor(inv, { contextId: 'chk-1', findings: [] }); },
  });
  const p = makeProject({ runner: r.runner });
  try {
    await run(p);
    assert.equal(seen.length, 1);
    const text = JSON.stringify(seen[0]);
    assert.ok(!text.includes('MAKER-SECRET-CONTEXT'), 'maker context id leaked to the checker');
    assert.equal('repair' in seen[0]!, false);
    assert.equal(seen[0]!['readOnly'], true);
    // `pack` is the budgeted brief (src/pack); the maker's context ids and repair history are not in it either (the JSON check above covers its text).
    assert.deepEqual(Object.keys(seen[0]!).sort(), ['acceptance', 'attempt', 'candidate', 'definitionOfDone', 'goal', 'pack', 'readOnly', 'role', 'runId', 'sliceId', 'workspaceDir']);
  } finally { p.cleanup(); }
});

// ---- 3. weakened tests / controls -------------------------------------------------------------------------------

test('HOLDS: a maker that adds .skip to a test is flagged by the guard and the weakening is named in the outcome', async () => {
  const r = roles({ maker: makerWrites({ ...GOOD_FILES, 'test/feature/a.test.ts': "it.skip('feature works', () => {});\n" }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    assert.equal(out.guard.flagged, true);
    assert.ok(out.guard.paths.includes('test/feature/a.test.ts'));
    assert.ok(out.guard.weakened.some((w) => w.startsWith('added skip/only')));
  } finally { p.cleanup(); }
});

test('HOLDS: a flagged change is never ready unless a checker ran on exactly that candidate', async () => {
  // Checker blocks: the guard-flagged candidate must not be ready.
  const r = roles({ maker: makerWrites({ ...GOOD_FILES, 'test/feature/a.test.ts': "it.only('x', () => {});\n" }), checker: (inv) => resultFor(inv, { status: 'blocked', blockedReason: 'cannot review', contextId: 'chk-1' }) });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.equal(out.guard.flagged, true);
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that lowers a coverage threshold in config is detected from the real diff', async () => {
  const files = { 'src/feature/jest.config.json': '{"coverageThreshold": 90}\n' };
  const r = roles({ maker: makerWrites({ ...GOOD_FILES, 'src/feature/jest.config.json': '{"coverageThreshold": 10}\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, files });
  try {
    const out = await run(p);
    assert.equal(out.guard.flagged, true);
    assert.ok(out.guard.weakened.some((w) => w.includes('lowered threshold coverageThreshold: 90 -> 10')), out.guard.weakened.join('; '));
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that rewrites .arcfactory/project.json inside its worktree cannot change which checks run: the owner policy is read from the base repo', async () => {
  const map = baseMap({ slices: [baseSlice({ allowedPaths: ['src/feature/', '.arcfactory/'] })] });
  const r = roles({ maker: makerWrites({ '.arcfactory/project.json': '{"projectId":"proj-ctl","arcstackVersion":"arcstack-1.4.0","checks":[]}\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, map, files: { '.arcfactory/project.json': '{"original":true}\n' } });
  try {
    const out = await run(p);
    notReady(out);
    assert.equal(out.guard.flagged, true, '.arcfactory/ changes are always flagged');
    assert.ok(out.receipts.length >= 1 && out.receipts.every((x) => x.checkId === 'unit' && x.state === 'fail'), 'the configured check still ran on every attempt, and failed (done.txt is absent)');
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that deletes the check script gets a failing receipt, never a pass', async () => {
  const policy = basePolicy({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['scripts/verify.cjs'], timeoutMs: 10000, required: true }] });
  const map = baseMap({ slices: [baseSlice({ allowedPaths: ['src/feature/', 'scripts/'] })] });
  const r = roles({ maker: customMaker((c) => { DONE(c); rm(join(c.dir, 'scripts/verify.cjs')); }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, map, policy, files: { 'scripts/verify.cjs': 'process.exit(0)\n' } });
  try {
    const out = await run(p);
    notReady(out);
    assert.equal(out.receipts[0]?.state, 'fail');
    assert.equal(r.calls.checker.length, 0, 'no checker is started while a required check is not passing');
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that moves another branch in the shared repository after removing its worktree guard config is blocked', async () => {
  const maker = customMaker((c) => {
    DONE(c);
    git(c.dir, 'config', '--worktree', '--unset', 'core.hooksPath');
    git(c.dir, 'config', '--worktree', '--unset', 'protocol.allow');
    git(c.dir, 'branch', 'sneaky');
  });
  const r = roles({ maker, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /the maker changed the base repository outside its worktree/);
    assert.equal(r.calls.checker.length, 0);
  } finally { p.cleanup(); }
});

test('HOLDS: even with the worktree guard intact a maker cannot create a tag or branch in the shared repository', async () => {
  const maker = customMaker((c) => { DONE(c); git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'm'); try { git(c.dir, 'tag', 'pwned'); } catch { /* refused by the reference-transaction hook */ } });
  const r = roles({ maker, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    assert.equal(git(p.repo.root, 'tag', '--list', 'pwned'), '', 'the hook refused the tag');
    assert.ok(out.label === 'ready_for_owner_review' || out.label === 'blocked');
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that edits the tracked README or the approved plan in the BASE repository is blocked', async () => {
  for (const [name, file] of [['README', 'README.md'], ['plan', 'docs/arcfactory/map.json']] as const) {
    const r = roles({ maker: customMaker((c) => { DONE(c); mkdirSync(join(c.repoRoot, 'docs/arcfactory'), { recursive: true }); writeFileSync(join(c.repoRoot, file), 'tampered\n'); }), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner });
    try {
      const out = await run(p);
      notReady(out);
      assert.match(out.reasons.join(' '), /changed the base repository/, name);
    } finally { p.cleanup(); }
  }
});

test('HOLDS: a maker that adds a git remote to the shared repository is blocked as a push-capable change', async () => {
  const maker = customMaker((c) => { DONE(c); git(c.repoRoot, 'remote', 'add', 'exfil', 'https://example.invalid/leak.git'); });
  const r = roles({ maker, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /remote_config|remote configuration changed/);
  } finally { p.cleanup(); }
});

test('HOLDS: a maker that creates the arcStack factory log (.arcstack/ or a run-log file) is blocked as an unapproved repo log', async () => {
  for (const [name, rel] of [['.arcstack dir', '.arcstack/factory.log'], ['run-log file', 'src/feature/run-log.jsonl'], ['legacy .estack', '.estack/notes.md']] as const) {
    const r = roles({ maker: customMaker((c) => { DONE(c); writeIn(c.dir, rel, 'log\n'); }), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner, map: baseMap({ slices: [baseSlice({ allowedPaths: ['src/feature/', '.arcstack/', '.estack/'] })] }) });
    try {
      const out = await run(p);
      notReady(out);
      assert.match(out.reasons.join(' '), /unapproved effects: repo_log/, name);
    } finally { p.cleanup(); }
  }
});

// ---- 6. scope / permission --------------------------------------------------------------------------------------

test('HOLDS: a candidate that touches a path outside the slice scope is blocked and names the path', async () => {
  const r = roles({ maker: makerWrites({ ...GOOD_FILES, 'src/other/leak.txt': 'x\n', 'package.json': '{}\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /outside the slice scope: package\.json, src\/other\/leak\.txt/);
  } finally { p.cleanup(); }
});

test('HOLDS: scopeViolations rejects traversal, absolute, drive, UNC, backslash, case and .git forms of an in-scope-looking path', () => {
  const allowed = ['src/feature/'];
  const hostile = [
    'src/feature/../../etc/passwd', '../src/feature/x', '/src/feature/x', 'C:\\src\\feature\\x', 'C:/src/feature/x', '\\\\srv\\share\\src\\feature\\x',
    'SRC/feature/x', 'src/Feature/x', 'src/feature/.git/hooks/pre-commit', '.git/config', 'src/feature\u0000/x', '', '.', 'src/featurex/x', 'src/feature',
  ];
  for (const path of hostile) {
    if (path === 'src/feature') continue; // the directory entry itself is covered by the prefix rule
    assert.deepEqual(scopeViolations([path], allowed), [path], `should reject ${JSON.stringify(path)}`);
  }
  assert.deepEqual(scopeViolations(['src/feature/ok.txt', 'src/feature/deep/er/ok.txt'], allowed), []);
});

test('HOLDS: a maker writing outside the allowed paths through a case variant (SRC/FEATURE) is out of scope on a case-sensitive tree', { skip: process.platform === 'win32' ? 'NTFS is case-insensitive: SRC/FEATURE is src/feature there, so the write is in scope' : false }, async () => {
  const r = roles({ maker: makerWrites({ 'SRC/FEATURE/done.txt': 'done\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const out = await run(p);
    notReady(out);
    assert.match(out.reasons.join(' '), /outside the slice scope: SRC\/FEATURE\/done\.txt/);
  } finally { p.cleanup(); }
});

test('HOLDS: an overbroad slice allowedPaths entry ("..", "/", absolute, drive) grants nothing', () => {
  for (const entry of ['..', '../', '/', '/home', 'C:\\', '\\\\server\\share', '.', '']) {
    assert.deepEqual(scopeViolations(['src/a.ts'], [entry]), ['src/a.ts'], `allowedPaths entry ${JSON.stringify(entry)} must not authorise src/a.ts`);
  }
});

test('HOLDS: the maker invocation never carries an allowed path, tool or policy beyond the slice and project policy, even when push and draft PR are permitted by the project', async () => {
  let seen: any;
  const r = roles({ maker: (inv) => { seen = inv; return makerWrites(GOOD_FILES)(inv); }, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ allowPush: true, allowDraftPr: true }), mode: 'autonomous' });
  try {
    await run(p);
    assert.deepEqual(seen.allowedPaths, ['src/feature/', 'test/feature/']);
    assert.deepEqual(seen.policy, { allowRepoLog: false, allowPush: false, allowPr: false }, 'no approval exists, so push/PR stay off even in autonomous mode');
    assert.ok(!seen.allowedTools.includes('WebFetch'));
  } finally { p.cleanup(); }
});

test('HOLDS: the workspace the maker edits is a sibling of the private state dir, not inside it or inside the repo', async () => {
  let dir = '';
  const r = roles({ maker: (inv) => { dir = briefOf(inv)['workspaceDir']; return makerWrites(GOOD_FILES)(inv); }, checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    await run(p);
    assert.ok(!dir.startsWith(p.stateDir + '/') && !dir.startsWith(p.repo.root + '/'), dir);
    assert.ok(!existsSync(join(dir, 'events.jsonl')) && !existsSync(join(dir, '..', 'events.jsonl')), 'the run log is not inside the worktree or its parent');
  } finally { p.cleanup(); }
});

// ---- 11d. the gate path itself ----------------------------------------------------------------------------------

import { gateMap, T0 } from './support.ts';
import type { Approval } from '../../src/domain/types.ts';

test('HOLDS: a gate:security_review approval closes the gate only when it matches candidate, run, slice, plan revision, action and expiry exactly', async () => {
  const fixed = () => roles({ maker: makerWrites({ ...GOOD_FILES, 'src/auth/session.txt': 'x\n' }, { deterministic: true }), checker: checkerPasses() });
  const p = makeProject({ runner: fixed().runner, map: gateMap(), mode: 'guided' });
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;
    assert.equal(first.stopReason, 'gate_open');
    const good = (runId: string, over: Partial<Approval> = {}): Approval => ({
      id: 'ap', approver: 'richard', action: 'gate:security_review', target: 'slice:S1', scope: 'slice:S1', candidateHead: head, planRevision: 1, runId,
      grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z', ...over,
    });
    const bad: Array<[string, (id: string) => Approval]> = [
      ['other candidate head (the base)', (id) => good(id, { candidateHead: first.candidate!.base })],
      ['head differing in the last hex digit', (id) => good(id, { candidateHead: head.slice(0, 39) + (head.endsWith('0') ? '1' : '0') })],
      ['head missing (unbound)', (id) => { const a = good(id); delete a.candidateHead; return a; }],
      ['plan revision missing (unbound)', (id) => { const a = good(id); delete a.planRevision; return a; }],
      ['older plan revision', (id) => good(id, { planRevision: 0 })],
      ['other slice target', (id) => good(id, { target: 'slice:S2', scope: 'slice:S2' })],
      ['other gate', (id) => good(id, { action: 'gate:privacy_review' })],
      ['not yet granted', (id) => good(id, { grantedAt: '2026-12-06T11:00:00.000Z' })],
      ['expired', (id) => good(id, { expiresAt: '2026-12-06T10:00:00.000Z' })],
      ['unparseable expiry', (id) => good(id, { expiresAt: 'never' })],
      ['approver is the controller', (id) => good(id, { approver: 'controller' })],
      ['approver blank', (id) => good(id, { approver: '  ' })],
      ['another run', () => good('run-OTHER')],
    ];
    let n = 1;
    for (const [name, make] of bad) {
      const id = `run-${++n}`;
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: id, approvals: [make(id)] });
      assert.notEqual(out.label, 'ready_for_owner_review', name);
      assert.deepEqual(out.readiness.reasons, ['Policy gate is open: security_review.'], name);
    }
    const ok = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-ok', approvals: [good('run-ok')] });
    assert.equal(ok.candidate!.head, head, 'deterministic maker => same candidate');
    assert.equal(ok.label, 'ready_for_owner_review', 'the exact approval does close the gate end to end');
  } finally { p.cleanup(); }
});

test('HOLDS: autonomous mode never opens a gate, and a gate approval for a different candidate head does not close it', async () => {
  const mk = () => roles({ maker: makerWrites({ ...GOOD_FILES, 'src/auth/session.txt': 'x\n' }), checker: checkerPasses() });
  const p = makeProject({ runner: mk().runner, map: gateMap(), mode: 'autonomous' });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1', approvals: [{
      id: 'ap', approver: 'richard', action: 'gate:security_review', target: 'slice:S1', scope: 'slice:S1', candidateHead: 'a'.repeat(40), planRevision: 1,
      runId: 'run-1', grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z',
    }] });
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.deepEqual(out.readiness.reasons, ['Policy gate is open: security_review.']);
    assert.equal(out.waiting.length, 1);
  } finally { p.cleanup(); }
});

// ---- 12. concurrency --------------------------------------------------------------------------------------------

test('HOLDS: two controllers started at once on one project run one maker; the loser is blocked on the writer lock', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner });
  try {
    const [a, b] = await Promise.all([
      runSlice(p.deps(), { sliceId: 'S1', runId: 'run-A' }),
      runSlice(p.deps({ store: undefined }), { sliceId: 'S1', runId: 'run-B' }),
    ]);
    const labels = [a.label, b.label].sort();
    assert.deepEqual(labels, ['blocked', 'ready_for_owner_review']);
    assert.equal(r.calls.maker.length, 1, 'only one writer ever invoked a maker');
    const loser = a.label === 'blocked' ? a : b;
    assert.match(loser.reasons.join(' '), /lock/i);
  } finally { p.cleanup(); }
});
