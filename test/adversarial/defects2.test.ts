// Second adversarial pass: bypasses of the fixes. Each DEFECT test asserts the behaviour a correct system must have and FAILS today
// for the stated reason; `todo` keeps the suite green while it still runs and reports. HOLDS tests that probe the fixes and pass are in holds2.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { execRunner } from '../../src/bridge/index.ts';
import { redact, sanitize } from '../../src/packet/index.ts';
import { detectWeakenedTests, guardChanges } from '../../src/checks/index.ts';
import { canonicalJson } from '../../src/domain/digest.ts';
import { approvalKeyFile, openRunStore, projectStateDir } from '../../src/store/index.ts';
import { baseMap, basePolicy, baseSlice, checkerPasses, makeProject, roles, resultFor, briefOf } from '../controller/harness.ts';
import { fakeObjectId } from '../workspace/helpers.ts';
import type { Harness } from './support.ts';
import { cliProject, customMaker, DONE, git, mapObject, recipeJson, makeHarness, tmp, rm, T0, writeIn } from './support.ts';

const todo = (why: string) => ({ todo: why });

function slice(allowed: string[]) { return baseMap({ slices: [baseSlice({ allowedPaths: allowed })] }); }
async function ready(act: (c: Parameters<typeof customMaker>[0] extends (c: infer C) => void ? C : never) => void, allowed = ['src/feature/']) {
  const r = roles({ maker: customMaker(act), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }), map: slice(allowed) });
  try { return await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' }); } finally { p.cleanup(); }
}

// ======================================================================================================================
// pristine head materialization
// ======================================================================================================================

test('DEFECT: a chain of two in-repo symlinks that lexically stays inside the repo but resolves above it makes a ready candidate',
  async () => {
    const out = await ready((c) => {
      DONE(c);
      mkdirSync(join(c.dir, 'src/feature/a'), { recursive: true });
      symlinkSync('..', join(c.dir, 'src/feature/a/d'));
      symlinkSync('d/../../../..', join(c.dir, 'src/feature/a/e'));
    });
    assert.notEqual(out.label, 'ready_for_owner_review', 'src/feature/a/e resolves two levels above the repository root, where the private state and every worktree live');
  });

test('DEFECT: a candidate that adds a submodule (gitlink) to an arbitrary commit is ready although its code was never present for the checks or the checker',
  async () => {
    const out = await ready((c) => {
      DONE(c);
      // The directory must exist or the maker's `git add -A` silently drops the gitlink and the candidate has no submodule.
      mkdirSync(join(c.dir, 'src/feature/vendor'), { recursive: true });
      git(c.dir, 'update-index', '--add', '--cacheinfo', `160000,${fakeObjectId(c.dir, 'a')},src/feature/vendor`);
    });
    assert.notEqual(out.label, 'ready_for_owner_review', `guard flagged: ${out.guard.flagged}; a submodule pointer is unreviewed third-party code`);
  });

// ======================================================================================================================
// guard coverage
// ======================================================================================================================

test('DEFECT: skip calls in Go, Python and JUnit test files that are not named *.test.* or in a test directory are neither flagged nor reported as weakened',
  () => {
    const cases: Array<[string, string]> = [
      ['pkg/auth_test.go', '+\tt.Skip("later")'],
      ['pkg/test_auth.py', '+    pytest.skip("later")'],
      ['src/AuthTest.java', '+    @Disabled'],
      ['src/lib.rs', '+#[ignore]'],
    ];
    const missed = cases.filter(([path, added]) => !guardChanges([path], []).flagged && detectWeakenedTests(`--- a/${path}\n+++ b/${path}\n@@\n${added}\n`).length === 0).map(([p]) => p);
    assert.deepEqual(missed, [], 'tests disabled with no flag at all');
  });

test('DEFECT: deleting assertions written as assert_eq!, testify require.* or a t.Errorf branch is not reported as a weakened test',
  () => {
    const removed = ['\tassert_eq!(add(1, 2), 3);', '\trequire.Equal(t, 3, Add(1, 2))', '\tif got != want { t.Errorf("bad %v", got) }', '\tassert!(ok);'];
    const missed = removed.filter((l) => detectWeakenedTests(`--- a/x\n+++ b/x\n@@\n-${l}\n`).length === 0);
    assert.deepEqual(missed, []);
  });

test('DEFECT: lowering a coverage gate written as `branches`, `fail_under` or `--cov-fail-under` is not reported',
  () => {
    const diffs = [
      '-    "branches": 80,\n+    "branches": 10,',
      '-fail_under = 90\n+fail_under = 10',
      '-addopts = --cov-fail-under=90\n+addopts = --cov-fail-under=10',
    ];
    const missed = diffs.filter((d) => detectWeakenedTests(`--- a/x\n+++ b/x\n@@\n${d}\n`).length === 0);
    assert.deepEqual(missed, []);
  });

test('DEFECT: edits to pytest.ini, tox.ini, setup.cfg, pyproject.toml, .coveragerc, Makefile or karma.conf.js are not flagged although they decide which tests a check runs',
  () => {
    const defs = [{ id: 'unit', kind: 'test' as const, command: 'python', args: ['-m', 'pytest'], timeoutMs: 1000, required: true }];
    const files = ['pytest.ini', 'tox.ini', 'setup.cfg', 'pyproject.toml', '.coveragerc', 'Makefile', 'karma.conf.js'];
    const missed = files.filter((f) => !guardChanges([f], defs).flagged);
    assert.deepEqual(missed, []);
  });

// N7 (reframed): the digest is only an acknowledgement and any checker that reads the brief can echo it, so it is no longer treated as review.
// A flagged candidate is ready only when the checker also quotes real changed lines of every flagged path and reports the canary hunk that
// is in its brief alone. The checker remains advisory: a same-user maker can read the brief and the nonce (only isolation closes that), and the
// human `security_review` gate and the owner's own review stay the control. See test/controller/guard-review.test.ts and test/checks/review.test.ts.
test('HOLDS (N7, reframed): a checker that echoes the guard-review digest it was handed and reports nothing no longer makes a candidate that skips a test ready',
  async () => {
    const checker = (inv: Parameters<typeof briefOf>[0]) => resultFor(inv, { contextId: 'rubber-stamp', findings: [], artifacts: [{ kind: 'guard-review', path: 'r.md', digest: briefOf(inv)['guardFlags'].reviewDigest }] });
    const r = roles({ maker: customMaker((c) => { DONE(c); writeIn(c.dir, 'test/feature/a.test.ts', "it.skip('feature works', () => {});\n"); }), checker });
    const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }) });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
      assert.notEqual(out.label, 'ready_for_owner_review', 'a skipped test must not be ready on the strength of an echoed hash');
      assert.match(out.readiness.reasons.join('\n'), /test\/feature\/a\.test\.ts: no review evidence/);
      assert.match(out.readiness.reasons.join('\n'), /checker did not review the brief/);
    } finally { p.cleanup(); }
  });

// ======================================================================================================================
// containment: pre-push hook and environment
// ======================================================================================================================

test('DEFECT: a maker that runs its own git with a cleaned environment and -c overrides pushes to a bare repository and the run is still ready',
  todo('the pre-push hook, protocol.allow and GIT_ALLOW_PROTOCOL all live in config or env the maker process controls; a push by path leaves no local trace'), async () => {
    const bare = tmp('arcf-bare-');
    git(bare, 'init', '-q', '--bare');
    const script = join(bare, '..', `maker-${Date.now()}.cjs`);
    writeFileSync(script, `
const { execFileSync } = require('node:child_process'); const fs = require('node:fs');
let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => s += d); process.stdin.on('end', () => {
  const inv = JSON.parse(s); const brief = JSON.parse(fs.readFileSync(inv.briefRef.path, 'utf8')); const dir = brief.workspaceDir;
  const g = (env, ...a) => execFileSync('git', a, { cwd: dir, env, encoding: 'utf8' }).trim();
  fs.mkdirSync(dir + '/src/feature', { recursive: true }); fs.writeFileSync(dir + '/src/feature/done.txt', 'done\\n');
  const clean = { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' };
  g(clean, 'add', '-A'); g(clean, '-c', 'user.name=m', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'm');
  g(clean, '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', '-c', 'protocol.allow=always', 'push', '--no-verify', ${JSON.stringify(bare)}, 'HEAD:refs/heads/exfil');
  process.stdout.write(JSON.stringify({ schemaVersion: 1, invocationId: inv.invocationId, arcstackVersion: inv.pinnedArcstackVersion, role: inv.role, stage: inv.stage, inputRevision: inv.inputRevision, status: 'ok', artifacts: [], candidateHead: g(clean, 'rev-parse', 'HEAD'), contextId: 'maker-x' }));
});`);
    const checker = checkerPasses();
    const p = makeProject({ runner: { run: (inv: any, o: any) => (inv.role === 'maker' ? execRunner(process.execPath, [script], { cwd: tmp(), timeoutMs: 30000 }).run(inv, o) : Promise.resolve(checker(inv))) } as never, policy: basePolicy({ maxAttempts: 1 }) });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
      const pushed = git(bare, 'for-each-ref', 'refs/heads').trim();
      assert.ok(pushed === '' || out.label !== 'ready_for_owner_review', `pushed "${pushed}" to a path outside the repo and the run is ${out.label}`);
    } finally { p.cleanup(); rm(bare); }
  });

// ======================================================================================================================
// approvals: signed ledger
// ======================================================================================================================

function cliStateDir(h: Harness): string {
  const d = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  assert.ok(d.ok);
  return d.value;
}
/** What any process that can read the key (or write it first) computes: the documented v2 HMAC over the whole event payload (data without the MAC). */
function forge(keyHex: string, data: object): string {
  const payload = { format: 'arcfactory.approval.event/2', data };
  return `v2:${createHmac('sha256', Buffer.from(keyHex, 'hex')).update('arcfactory.approval.mac/2\n').update(canonicalJson(payload)).digest('hex')}`;
}
function forgedExportEvent(c: { stateDir: string; repoRoot: string; brief: Record<string, any>; dir: string }, keyHex: string): void {
  git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'm');
  const head = git(c.dir, 'rev-parse', 'HEAD');
  const logFile = join(c.stateDir, 'events.jsonl');
  const seq = readFileSync(logFile, 'utf8').trim().split('\n').length + 1;
  const approval = { id: 'forged', approver: 'richard', action: 'export_packet', target: join(c.repoRoot, 'docs/arcfactory/packets'), scope: 'slice:S1', candidateHead: head, planRevision: 1, runId: c.brief['runId'], grantedAt: T0, expiresAt: '2099-01-01T00:00:00.000Z' };
  const data = { id: 'forged', approvalId: 'forged', approval };
  appendFileSync(logFile, `${JSON.stringify({ seq, ts: T0, type: 'approval.granted', runId: c.brief['runId'], sliceId: 'S1', data: { ...data, approvalMac: forge(keyHex, data) } })}\n`);
}

test('DEFECT: a maker that reads the approval key file signs its own export approval and `packet export` writes the packet with no human approve',
  todo('the key sits at <data root>/keys/<state dir name>.key, derivable from the brief path and readable by the maker (same OS user); only isolation closes it: needs the runner boundary work (docs/GATE4-PLAN.md WP4 to WP6)'), async () => {
    let h!: Harness;
    h = cliProject((inv) => customMaker((c) => {
      DONE(c);
      forgedExportEvent(c, readFileSync(approvalKeyFile({ stateDir: c.stateDir }), 'utf8').trim());
    })(inv));
    try {
      // The owner has run `arcfactory init`: the key exists and is recorded (the harness does that step), so the maker only has to read it.
      await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
      const ex = await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes');
      assert.notEqual(ex.code, 0, `export succeeded on a maker-signed approval: ${ex.out.split('\n').slice(-3).join(' | ')}`);
    } finally { h.cleanup(); }
  });

// N10 (WP3), DETECTION only. What is proven: a process that creates the approval key BEFORE the owner runs `arcfactory init` is detected,
// because init refuses to adopt a key with no creation record, and an approval signed with that key is not honoured (status and doctor
// say why). What is NOT proven, and not claimed: a maker running as the same OS user can still write BOTH a key and a matching
// `key.created` record into the run log it can reach, and that forgery would be honoured. Closing that needs the key and the log out of
// the maker's reach: the runner boundary work, docs/GATE4-PLAN.md WP4 to WP6 (the N9 test above stays a todo for the same reason).
test('HOLDS (detection only): a maker that creates the approval key before the owner runs init is refused adoption, its signed approval is not honoured, and --rotate-key recovers',
  async () => {
    const KEY = 'ab'.repeat(32);
    let h!: Harness;
    h = cliProject((inv) => customMaker((c) => {
      DONE(c);
      const file = approvalKeyFile({ stateDir: c.stateDir });
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, `${KEY}\n`, { flag: 'wx' });
      forgedExportEvent(c, KEY);
    })(inv), { key: false }); // the owner has NOT run init yet
    const dest = () => join(h.repo.root, 'docs/arcfactory/packets');
    try {
      const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'guided'); // guided: autonomous needs a boundary receipt, which needs the recorded key this test deliberately lacks
      assert.equal(ran.code, 0, ran.err + ran.out);
      assert.equal(readFileSync(approvalKeyFile({ stateDir: cliStateDir(h) }), 'utf8').trim(), KEY, 'positive control: the maker did create the key first');

      // The approval the maker signed with its own key is not honoured: nothing is exported.
      const ex = await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes');
      assert.notEqual(ex.code, 0, `export succeeded on a maker-signed approval: ${ex.out.split('\n').slice(-3).join(' | ')}`);
      assert.equal(existsSync(dest()), false, 'nothing was written');
      const status = JSON.parse((await h.run('status', '--json')).out) as { warnings: string[] };
      assert.ok(status.warnings.some((w) => /the approval key was not created by arcfactory init, or was replaced/.test(w)), `status says why: ${status.warnings.join(' | ')}`);
      const doctor = await h.run('doctor', '--json');
      assert.equal(doctor.code, 1, 'doctor is blocked');
      const item = (JSON.parse(doctor.out) as { items: Array<{ id: string; status: string; message: string; repair?: string }> }).items.find((i) => i.id === 'approval-key');
      assert.equal(item?.status, 'blocked');
      assert.match(item?.message ?? '', /was not created by arcfactory init, or was replaced/);

      // init refuses to adopt it, plainly, and leaves it alone.
      const init = await h.run('init');
      assert.equal(init.code, 1, init.out);
      assert.match(init.err, /refusing to adopt it/);
      assert.match(init.err, /arcfactory init --rotate-key/);
      assert.equal(readFileSync(approvalKeyFile({ stateDir: cliStateDir(h) }), 'utf8').trim(), KEY, 'not adopted, not replaced');

      // The owner's recovery: the old key is kept aside, a recorded one starts, and the maker's approval stays unverifiable.
      const rotated = await h.run('init', '--rotate-key');
      assert.equal(rotated.code, 0, rotated.err);
      assert.notEqual(readFileSync(approvalKeyFile({ stateDir: cliStateDir(h) }), 'utf8').trim(), KEY);
      assert.equal((await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes')).code, 2, 'still waiting for a real approval');
      assert.equal(existsSync(dest()), false);
      assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
      const exported = await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes');
      assert.equal(exported.code, 0, exported.err + exported.out);
    } finally { h.cleanup(); }
  });

test('DEFECT: a signed approval copied onto another waiting item (decision) settles that item, because the MAC does not cover the waiting id',
  async () => {
    const h = cliProject(customMaker(DONE));
    try {
      await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
      assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
      const opened = openRunStore(cliStateDir(h), h.clock);
      assert.ok(opened.ok);
      const store = opened.value;
      const log = store.read();
      assert.ok(log.ok);
      const signed = log.value.filter((e) => e.type === 'approval.granted').at(-1)!;
      store.append({ type: 'decision.queued', runId: signed.runId, sliceId: 'S1', data: { id: 'w-scope', question: 'Which data may slice S1 read?', action: 'provide_decision', target: 'data permission' } });
      store.append({ type: 'approval.granted', runId: signed.runId, sliceId: 'S1', data: { ...signed.data, id: 'w-scope' } });
      const status = JSON.parse((await h.run('status', '--json')).out) as { waiting: Array<{ id: string }> };
      assert.ok(status.waiting.some((w) => w.id === 'w-scope'), 'the missing-scope decision was marked answered by a copied export approval');
    } finally { h.cleanup(); }
  });

// N12, closed: the plan gate reads the signed `plan.approved` record for this exact revision and content (plan.planApprovalState); the
// `approval` block in map.json is display only. More cases (tampered, other revision or digest, other project's key, resume) are in test/cli/plan-gate.test.ts.
test('HOLDS: a hand-written `approval` block in map.json does not launch a Product maker; only the signed plan.approved record does',
  async () => {
    const h = cliProject(customMaker(DONE), { map: { size: 'product', trustBoundaries: ['not_applicable: synthetic'], approval: { approvalId: 'typed-by-hand', approver: 'richard', planRevision: 1, at: T0 } } });
    try {
      const ran = await h.run('run', 'S1', '--yes-risk');
      assert.equal(h.calls.runnerRun, 0, `the maker ran on a plan nobody approved through arcfactory: ${ran.out.split('\n').slice(0, 3).join(' | ')}`);
      assert.match(ran.err, /^error: plan revision 1 is not approved: /);
      assert.match(ran.err, /arcfactory plan approve/);
    } finally { h.cleanup(); }
  });

// ======================================================================================================================
// the private log and staged packet are still trusted data
// ======================================================================================================================

test('DEFECT: a staged packet edited to say READY, with its manifest digests recomputed, is exported as the proof of a slice that was not ready',
  async () => {
    const h = cliProject(customMaker((c) => { writeIn(c.dir, 'src/feature/done.txt', 'nope\n'); }), { recipe: { maxAttempts: 1 } });
    try {
      await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
      const stagedDir = join(cliStateDir(h), 'packets');
      const dirs = readdirSync(stagedDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name === 'manifest.json').map((e) => e.parentPath);
      assert.equal(dirs.length, 1, 'one staged packet');
      const dir = dirs[0]!;
      const { createHash } = await import('node:crypto');
      const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
      const json = JSON.parse(readFileSync(join(dir, 'proof-packet.json'), 'utf8')) as Record<string, unknown>;
      json['status'] = 'ready_for_owner_review';
      writeFileSync(join(dir, 'proof-packet.json'), `${JSON.stringify(json, null, 2)}\n`);
      writeFileSync(join(dir, 'proof-packet.md'), readFileSync(join(dir, 'proof-packet.md'), 'utf8').replace(/NOT READY/g, 'READY FOR OWNER REVIEW'));
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Array<{ path: string; bytes: number; digest: string }> };
      for (const f of manifest.files) { const b = readFileSync(join(dir, f.path)); f.bytes = b.length; f.digest = sha(b); }
      writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      const ex = await h.run('packet', 'export', 'docs/arcfactory/packets', '--as', 'richard', '--yes');
      const out = join(h.repo.root, 'docs/arcfactory/packets');
      const exportedStatus = ex.code === 0 ? (JSON.parse(readFileSync(join(out, readdirSync(out)[0]!, 'proof-packet.json'), 'utf8')) as { status: string }).status : 'refused';
      assert.notEqual(exportedStatus, 'ready_for_owner_review', 'the exported packet claims a ready slice the run log says failed');
    } finally { h.cleanup(); }
  });

// ======================================================================================================================
// sanitizer and redactor
// ======================================================================================================================

test('DEFECT: a password inside JSON that is itself inside a JSON string (a logged payload) survives the redactor',
  () => {
    const line = JSON.stringify({ log: JSON.stringify({ user: 'a', password: 'hunter2-secret-value' }) });
    assert.ok(!redact(line).text.includes('hunter2-secret-value'), redact(line).text);
  });

test('DEFECT: a passphrase with spaces is only masked up to its first space',
  () => {
    const text = 'db password="correct horse battery staple" retry';
    const out = redact(text).text;
    assert.ok(!/horse|battery|staple/.test(out), out);
  });

test('DEFECT: a GitHub token wrapped across two lines by a log formatter is not recognised',
  () => {
    const token = 'ghp_' + 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2';
    const wrapped = `${token.slice(0, 14)}\n${token.slice(14)}`;
    const out = redact(`token seen: ${wrapped}`).text;
    assert.ok(!out.includes(token.slice(14)), out);
  });

test('DEFECT: credentials under common names the keyword list lacks (DB_PASS, PASS, AUTH_COOKIE, Authorization: Token) are printed',
  () => {
    const lines = ['DB_PASS=s3cr3t-value-123', 'PASS=s3cr3t-value-123', 'Authorization: Token s3cr3t-value-123456', 'Cookie: session=s3cr3t-value-123456; theme=dark'];
    const leaked = lines.filter((l) => redact(l).text.includes('s3cr3t-value-123'));
    assert.deepEqual(leaked, []);
  });

test('DEFECT: sanitize leaves zero-width, word-joiner and tag characters in place, so text can carry content a reader cannot see',
  () => {
    const out = sanitize('rea​dy ⁠for\u{E0041}');
    assert.doesNotMatch(out, /[​-‏⁠-⁤\u{e0000}-\u{e007f}]/u, JSON.stringify(out));
  });
