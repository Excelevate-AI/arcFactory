// Second adversarial pass, HOLDS: attacks on the fixes (pristine materialization, signed approvals, guard-review, push controls,
// gate resume, ordering, sanitizer/redactor) that the system defended. Real temp git repos and real processes; the role runner is the only fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSlice } from '../../src/controller/index.ts';
import { resumeRun } from '../../src/recovery/index.ts';
import { workspaceDirFor } from '../../src/controller/maker.ts';
import { execRunner } from '../../src/bridge/index.ts';
import { redact, sanitize } from '../../src/packet/index.ts';
import { materializeHead, verifyMaterialized, removeMaterialized } from '../../src/workspace/index.ts';
import { openApprovalSigner, openApprovalVerifier, approvalKeyFile, createApprovalKey, openRunStore, projectStateDir } from '../../src/store/index.ts';
import { readApprovalLedger, verifyApproval } from '../../src/policy/index.ts';
import type { Approval, RunEvent } from '../../src/domain/types.ts';
import { checkerPasses, makeProject, makerWrites, roles, resultFor, basePolicy, baseMap, baseSlice, GOOD_FILES } from '../controller/harness.ts';
import { fakeObjectId, makeRepo } from '../workspace/helpers.ts';
import type { Harness } from './support.ts';
import { cliProject, customMaker, DONE, gateMap, git, tmp, rm, T0, writeIn } from './support.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const scope = (allowed: string[]) => baseMap({ slices: [baseSlice({ allowedPaths: allowed })] });
async function slice(maker: Parameters<typeof roles>[0]['maker'], opts: { allowed?: string[]; checker?: Parameters<typeof roles>[0]['checker']; hooks?: Record<string, unknown>; files?: Record<string, string> } = {}) {
  const r = roles({ maker, checker: opts.checker ?? checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }), map: scope(opts.allowed ?? ['src/feature/']), ...(opts.files ? { files: opts.files } : {}) });
  try {
    const out = await runSlice(p.deps(opts.hooks ? { hooks: opts.hooks as never } : {}), { sliceId: 'S1', runId: 'run-1' });
    return { out, r, p, registered: git(p.repo.root, 'worktree', 'list', '--porcelain') };
  } finally { p.cleanup(); }
}
const notReady = (label: string) => assert.notEqual(label, 'ready_for_owner_review');

// ---- pristine materialization -------------------------------------------------------------------------------------------

test('HOLDS: materializeHead writes committed bytes raw: modes, symlinks inside the tree, export-ignore, .gitmodules and gitlinks are all honoured as committed and a later edit is detected', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const out = tmp('arcf-mat-');
  try {
    writeFileSync(join(repo.root, 'run.sh'), '#!/bin/sh\necho hi\n'); chmodSync(join(repo.root, 'run.sh'), 0o755);
    writeFileSync(join(repo.root, 'plain.txt'), 'plain\n');
    writeFileSync(join(repo.root, 'secret-doc.md'), 'kept\n');
    writeFileSync(join(repo.root, '.gitattributes'), 'secret-doc.md export-ignore\n* text=auto eol=crlf\n');
    writeFileSync(join(repo.root, '.gitmodules'), '[submodule "v"]\n\tpath = vendor\n\turl = ../v\n');
    symlinkSync('plain.txt', join(repo.root, 'alias'));
    git(repo.root, 'add', '-A');
    git(repo.root, 'update-index', '--add', '--cacheinfo', `160000,${fakeObjectId(repo.root, 'b')},vendor`);
    git(repo.root, 'commit', '-q', '-m', 'c');
    const head = git(repo.root, 'rev-parse', 'HEAD');
    const m = await materializeHead({ repoRoot: repo.root, head, dir: join(out, 'view') });
    assert.ok(m.ok, m.ok ? '' : m.errors.join());
    const dir = join(out, 'view');
    assert.equal(readFileSync(join(dir, 'plain.txt'), 'utf8'), 'plain\n', 'eol=crlf attribute not applied');
    assert.ok(existsSync(join(dir, 'secret-doc.md')), 'export-ignore does not drop a committed file');
    if (process.platform !== 'win32') assert.equal(lstatSync(join(dir, 'run.sh')).mode & 0o111, 0o111, 'executable bit kept'); // NTFS has no executable bit
    assert.ok(lstatSync(join(dir, 'alias')).isSymbolicLink());
    assert.ok(lstatSync(join(dir, 'vendor')).isDirectory() && readdirSync(join(dir, 'vendor')).length === 0, 'a gitlink is an empty directory');
    assert.ok(await verifyMaterialized(m.value));
    writeFileSync(join(dir, 'plain.txt'), 'changed\n');
    assert.equal(await verifyMaterialized(m.value), false, 'an edit after the export is detected');
    if (process.platform !== 'win32') { // NTFS has no mode bits to change
      writeFileSync(join(dir, 'plain.txt'), 'plain\n'); chmodSync(join(dir, 'plain.txt'), 0o755);
      assert.equal(await verifyMaterialized(m.value), false, 'a mode-only change is detected');
    }
    await removeMaterialized(repo.root, dir);
  } finally { rm(out); repo.cleanup(); }
});

test('HOLDS: a candidate whose tree cannot be written to disk (a path longer than the filesystem allows) is blocked and leaves no registered worktree behind', async () => {
  const { out, registered } = await slice(customMaker((c) => {
    DONE(c);
    const blob = git(c.dir, 'hash-object', '-w', '--stdin', ...[]) ;
    void blob;
  }));
  void out; void registered;
  const r = await slice(customMaker((c) => {
    DONE(c);
    const blob = (() => { const { execFileSync } = require_cp(); return execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: c.dir, input: 'x\n' }).toString().trim(); })();
    const long = `src/feature/${Array.from({ length: 30 }, () => 'd'.repeat(200)).join('/')}/f.txt`;
    // On stdin, not argv: a Windows command line is limited to about 32k characters, and this path is longer than that.
    const cp = require_cp();
    cp.execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: c.dir, input: `100644 ${blob}\t${long}\n` });
    cp.execFileSync('git', ['update-index', '--skip-worktree', '--stdin'], { cwd: c.dir, input: `${long}\n` });
  }));
  notReady(r.out.label);
  assert.match(r.out.reasons.join(' '), /could not be materialized/);
  assert.ok(!/-head/.test(r.registered), `a pristine worktree is still registered:\n${r.registered}`);
});
import { createRequire } from 'node:module';
const require_cp = () => createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');

test('HOLDS: a maker that tries every case of a checkable symlink escape (absolute, ../ out of the root, a link below a link) is blocked', async () => {
  for (const [name, link, target] of [['absolute', 'src/feature/a', '/etc'], ['dotdot', 'src/feature/b', '../../../..'], ['windows drive', 'src/feature/c', 'C:\\Windows'], ['unc', 'src/feature/d', '\\\\srv\\share']] as const) {
    const r = await slice(customMaker((c) => { DONE(c); symlinkSync(target, join(c.dir, link), 'file'); }));
    notReady(r.out.label);
    assert.match(r.out.reasons.join(' '), /symlink|outside the repository/, name);
  }
});

test('HOLDS: a file written below a committed symlink is refused instead of being written through it', async () => {
  const r = await slice(customMaker((c) => {
    DONE(c);
    const { execFileSync } = require_cp();
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: c.dir, input: 'pwn\n' }).toString().trim();
    const link = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: c.dir, input: 'sub' }).toString().trim();
    mkdirSync(join(c.dir, 'src/feature/sub'), { recursive: true });
    git(c.dir, 'update-index', '--add', '--cacheinfo', `120000,${link},src/feature/lnk`);
    git(c.dir, 'update-index', '--add', '--cacheinfo', `100644,${blob},src/feature/lnk/evil.txt`);
    git(c.dir, 'update-index', '--skip-worktree', 'src/feature/lnk/evil.txt');
  }));
  notReady(r.out.label);
});

// ---- ordering: check on one head, ready on another ------------------------------------------------------------------------

test('HOLDS: moving the maker worktree to a new commit after the pristine export exists never yields a ready label for a head other than the one checked', async () => {
  let ws = '';
  const hooks = { boundary: (name: string, ctx?: { dir?: string }) => { void ctx; if (name === 'snapshot.created' && ws) { writeIn(ws, 'src/feature/late.txt', 'late\n'); git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', 'late'); } } };
  const r = roles({ maker: customMaker((c) => { DONE(c); ws = c.dir; }), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, policy: basePolicy({ maxAttempts: 1 }) });
  try {
    const out = await runSlice(p.deps({ hooks: hooks as never }), { sliceId: 'S1', runId: 'run-1' });
    if (out.label === 'ready_for_owner_review') {
      assert.ok(out.receipts.every((x) => x.candidateHead === out.candidate!.head));
      assert.equal(git(workspaceDirFor(p.stateDir, 'run-1', 1), 'rev-parse', 'HEAD'), out.candidate!.head, 'ready names a head that is not the worktree head');
    }
    assert.equal(out.candidate?.head === git(ws, 'rev-parse', 'HEAD'), out.label !== 'ready_for_owner_review' ? out.candidate?.head === git(ws, 'rev-parse', 'HEAD') : true);
  } finally { p.cleanup(); }
});

test('HOLDS: a checker that edits the pristine export it was handed invalidates the candidate', async () => {
  const r = await (async () => {
    let pristine = '';
    const checker = (inv: Parameters<typeof resultFor>[0]) => { writeFileSync(join(pristine, 'src/feature/done.txt'), 'tampered\n'); return resultFor(inv, { contextId: 'chk-1', findings: [] }); };
    const rr = roles({ maker: customMaker(DONE), checker });
    const p = makeProject({ runner: rr.runner, policy: basePolicy({ maxAttempts: 1 }) });
    try {
      pristine = `${workspaceDirFor(p.stateDir, 'run-1', 1)}-head`;
      return await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    } finally { p.cleanup(); }
  })();
  notReady(r.label);
  assert.match(r.reasons.join(' '), /checker changed the worktree or its head|changed/);
});

// ---- gate resume ----------------------------------------------------------------------------------------------------------

const gateApproval = (head: string, over: Partial<Approval> = {}): Approval => ({
  id: 'ap-1', approver: 'richard', action: 'gate:security_review', target: 'slice:S1', scope: 'slice:S1', candidateHead: head, planRevision: 1, runId: 'run-1',
  grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z', ...over,
});

test('HOLDS: approve, then edit and commit in the maker worktree, then resume: the ready label still names exactly the approved head, with receipts for that head', async () => {
  const rr = roles({ maker: makerWrites({ ...GOOD_FILES, 'src/auth/session.txt': 'x\n' }, { deterministic: true }), checker: checkerPasses() });
  const p = makeProject({ map: gateMap(), runner: rr.runner });
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;
    const ws = workspaceDirFor(p.stateDir, 'run-1', 1);
    writeIn(ws, 'src/feature/done.txt', 'nope\n'); git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', 'late');
    const out = await resumeRun(p.deps(), { approvals: [gateApproval(head)] });
    assert.equal(out.outcome?.candidate?.head, head, 'never a different head than the one approved');
    // The resume may also check the moved worktree head; that evidence must never be a pass, and the approved head keeps its own pass.
    assert.ok(out.outcome!.receipts.filter((x) => x.candidateHead !== head).every((x) => x.state !== 'pass'), 'no passing receipt for a head that was not approved');
    assert.ok(out.outcome!.receipts.some((x) => x.candidateHead === head && x.state === 'pass'));
    // Observed: when the worktree moved, resume discards it and re-makes the slice (deterministic here, so the same head); a ready claim needs the approved head.
    assert.ok(rr.calls.maker.length <= 2);
  } finally { p.cleanup(); }
});

test('HOLDS: a gate approval for a head one hex digit away, or for another run, or past its expiry, leaves a resumed run open', async () => {
  const rr = roles({ maker: makerWrites({ ...GOOD_FILES, 'src/auth/session.txt': 'x\n' }, { deterministic: true }), checker: checkerPasses() });
  const p = makeProject({ map: gateMap(), runner: rr.runner });
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;
    const flipped = head.slice(0, 39) + (head.endsWith('0') ? '1' : '0');
    for (const a of [gateApproval(flipped), gateApproval(head, { runId: 'run-2' }), gateApproval(head, { expiresAt: '2026-12-06T09:00:00.000Z' }), gateApproval(head, { approver: 'controller' })]) {
      const out = await resumeRun(p.deps(), { approvals: [a] });
      assert.notEqual(out.outcome?.label, 'ready_for_owner_review', JSON.stringify(a));
    }
  } finally { p.cleanup(); }
});

// ---- approval ledger and key ----------------------------------------------------------------------------------------------

function ledgerFixture() {
  const keys = tmp('arcf-keys-');
  const state = join(tmp('arcf-state-'), 'projects', 'p-1');
  mkdirSync(state, { recursive: true });
  assert.ok(createApprovalKey({ stateDir: state, keysDir: keys }).ok, 'the explicit creation step');
  const signer = openApprovalSigner({ stateDir: state, keysDir: keys });
  assert.ok(signer.ok);
  const approval: Approval = { id: 'a1', approver: 'richard', action: 'export_packet', target: '/r/out', scope: 'slice:S1', candidateHead: 'c'.repeat(40), planRevision: 1, runId: 'run-1', grantedAt: T0, expiresAt: '2026-12-07T10:00:00.000Z' };
  const ev = (seq: number, a: Approval, mac: string, runId = 'run-1'): RunEvent => ({ seq, ts: T0, type: 'approval.granted', runId, sliceId: 'S1', data: { id: 'w1', approvalId: a.id, approval: a, approvalMac: mac } });
  return { keys, state, signer: signer.value, approval, ev, cleanup: () => { rm(keys); rm(dirname(dirname(state))); } };
}

test('HOLDS: changing any field of a signed approval (expiry, target, head, run, approver) or its MAC makes the ledger discard it', () => {
  const f = ledgerFixture();
  try {
    const mac = f.signer.sign(f.approval);
    const verifier = openApprovalVerifier({ stateDir: f.state, keysDir: f.keys });
    assert.ok(verifier.ok);
    const check = (a: Approval, m: unknown) => verifier.value.verify(a, m);
    assert.equal(readApprovalLedger([f.ev(1, f.approval, mac)], check).approvals.length, 1, 'positive control');
    const variants: Array<[string, Approval, unknown]> = [
      ['expiry', { ...f.approval, expiresAt: '2099-01-01T00:00:00.000Z' }, mac],
      ['target', { ...f.approval, target: '/elsewhere' }, mac],
      ['head', { ...f.approval, candidateHead: 'd'.repeat(40) }, mac],
      ['run', { ...f.approval, runId: 'run-2' }, mac],
      ['approver', { ...f.approval, approver: 'mallory' }, mac],
      ['key order does not matter but extra field does', { ...f.approval, extra: 1 } as Approval, mac],
      ['mac case', f.approval, mac.toUpperCase()],
      ['mac truncated', f.approval, mac.slice(0, 62)],
      ['mac empty', f.approval, ''],
      ['mac missing', f.approval, undefined],
      ['mac number', f.approval, 12345],
    ];
    for (const [name, a, m] of variants) {
      const ledger = readApprovalLedger([f.ev(1, a, m as string)], check);
      assert.equal(ledger.approvals.length, 0, name);
      assert.equal(ledger.forged.length, 1, name);
    }
  } finally { f.cleanup(); }
});

test('HOLDS: a signed approval replayed into another run, for another head, or after expiry does not verify, even though its signature is valid', () => {
  const f = ledgerFixture();
  try {
    const mac = f.signer.sign(f.approval);
    const verifier = openApprovalVerifier({ stateDir: f.state, keysDir: f.keys });
    assert.ok(verifier.ok);
    const ledger = readApprovalLedger([f.ev(1, f.approval, mac)], (a, m) => verifier.value.verify(a, m));
    assert.equal(ledger.approvals.length, 1);
    const req = { action: 'export_packet', target: '/r/out', scope: 'slice:S1' };
    const base = { runId: 'run-1', candidateHead: 'c'.repeat(40), planRevision: 1, now: '2026-12-07T09:00:00.000Z', isAuthentic: ledger.isAuthentic };
    assert.equal(verifyApproval(f.approval, req, base).ok, true, 'positive control');
    assert.equal(verifyApproval(f.approval, req, { ...base, runId: 'run-2' }).ok, false, 'other run');
    assert.equal(verifyApproval(f.approval, req, { ...base, candidateHead: 'e'.repeat(40) }).ok, false, 'other candidate');
    assert.equal(verifyApproval(f.approval, req, { ...base, planRevision: 2 }).ok, false, 'other plan revision');
    assert.equal(verifyApproval(f.approval, req, { ...base, now: '2026-12-07T10:00:00.000Z' }).ok, false, 'expired');
    assert.equal(verifyApproval({ ...f.approval, id: 'a2' }, req, base).ok, false, 'an approval the ledger never believed');
  } finally { f.cleanup(); }
});

test('HOLDS: a different, malformed or missing key reads every earlier approval as unsigned; a malformed key is reported, never replaced silently', () => {
  const f = ledgerFixture();
  try {
    const mac = f.signer.sign(f.approval);
    const keyFile = approvalKeyFile({ stateDir: f.state, keysDir: f.keys });
    const asLedger = () => { const v = openApprovalVerifier({ stateDir: f.state, keysDir: f.keys }); return v.ok ? readApprovalLedger([f.ev(1, f.approval, mac)], (a, m) => v.value.verify(a, m)).approvals.length : -1; };
    assert.equal(asLedger(), 1);
    writeFileSync(keyFile, `${'cd'.repeat(32)}\n`);
    assert.equal(asLedger(), 0, 'swapped key');
    writeFileSync(keyFile, 'not a key\n');
    assert.equal(asLedger(), -1, 'a malformed key is an error, not "no key"');
    assert.equal(openApprovalSigner({ stateDir: f.state, keysDir: f.keys }).ok, false, 'the signer refuses to overwrite a malformed key');
    assert.equal(readFileSync(keyFile, 'utf8'), 'not a key\n');
    rm(keyFile);
    assert.equal(asLedger(), 0, 'deleted key verifies nothing');
  } finally { f.cleanup(); }
});

test('HOLDS: eight processes racing `init` for the approval key end with one key, one creation record and the same fingerprint', async () => {
  const keys = tmp('arcf-keys-');
  const state = join(tmp('arcf-state-'), 'projects', 'p-race');
  mkdirSync(state, { recursive: true });
  try {
    const outs = await Promise.all(Array.from({ length: 8 }, () => new Promise<string>((resolve, reject) => {
      const c = spawn(process.execPath, [join(HERE, 'key-race-child.ts')], { env: { ...process.env, ARCF_CHILD: JSON.stringify({ stateDir: state, keysDir: keys }) } });
      let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('error', reject); c.on('close', () => resolve(o));
    })));
    const parsed = outs.map((o) => o.split(' '));
    assert.ok(parsed.every(([kind, fp]) => ['created', 'unchanged', 'refused'].includes(kind!) && /^[0-9a-f]{16}$/.test(fp ?? '')), outs.join(' | '));
    assert.equal(parsed.filter(([kind]) => kind === 'created').length, 1, 'exactly one racer created it');
    assert.equal(new Set(parsed.map(([, fp]) => fp)).size, 1, 'every racer reports the same key');
    assert.equal(readdirSync(keys).length, 1);
    const log = openRunStore(state, { now: () => new Date(T0) });
    assert.ok(log.ok);
    const events = log.value.read();
    assert.ok(events.ok);
    assert.equal(events.value.filter((e) => e.type === 'key.created').length, 1);
  } finally { rm(keys); rm(dirname(dirname(state))); }
});

test('HOLDS: an `approval.granted` the maker appends without the key is ignored, reported once as refused, and nothing is exported', async () => {
  let h!: Harness;
  h = cliProject((inv) => customMaker((c) => {
    DONE(c);
    git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'm');
    const head = git(c.dir, 'rev-parse', 'HEAD');
    const logFile = join(c.stateDir, 'events.jsonl');
    const seq = readFileSync(logFile, 'utf8').trim().split('\n').length + 1;
    const approval = { id: 'forged', approver: 'richard', action: 'export_packet', target: join(c.repoRoot, 'docs/arcfactory/packets'), scope: 'slice:S1', candidateHead: head, planRevision: 1, runId: c.brief['runId'], grantedAt: T0, expiresAt: '2099-01-01T00:00:00.000Z' };
    appendFileSync(logFile, `${JSON.stringify({ seq, ts: T0, type: 'approval.granted', runId: c.brief['runId'], sliceId: 'S1', data: { id: 'forged', approval, approvalMac: 'f'.repeat(64) } })}\n`);
  })(inv));
  try {
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const ex = await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes');
    assert.notEqual(ex.code, 0);
    assert.equal(existsSync(join(h.repo.root, 'docs/arcfactory/packets')), false);
    await h.run('status');
    const d = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
    assert.ok(d.ok);
    const s = openRunStore(d.value, h.clock);
    assert.ok(s.ok);
    const log = s.value.read();
    assert.ok(log.ok);
    assert.equal(log.value.filter((e) => e.type === 'approval.refused' && e.data['reason'] === 'bad_signature').length, 1, 'reported once, not once per command');
  } finally { h.cleanup(); }
});

test('HOLDS: a reordered private log is refused by status and export; a log cut back to an earlier point shows that earlier state and never a ready claim', async () => {
  const h = cliProject(customMaker((c) => { writeIn(c.dir, 'src/feature/done.txt', 'nope\n'); }), { recipe: { maxAttempts: 1 } });
  try {
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const d = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
    assert.ok(d.ok);
    const f = join(d.value, 'events.jsonl');
    const lines = readFileSync(f, 'utf8').trim().split('\n');
    const swapped = [...lines]; [swapped[4], swapped[5]] = [swapped[5]!, swapped[4]!];
    writeFileSync(f, `${swapped.join('\n')}\n`);
    const st = await h.run('status');
    assert.equal(st.code, 1);
    assert.match(st.err, /gap or duplicate/);
    assert.equal((await h.run('packet', 'export', 'docs/arcfactory/packets', '--as', 'richard', '--yes')).code, 1);
    writeFileSync(f, `${lines.slice(0, 8).join('\n')}\n`);
    assert.doesNotMatch((await h.run('status')).out, /Ready: (yes|ready)/i);
  } finally { h.cleanup(); }
});

test('HOLDS: forged slice.label events do not make status claim a slice is ready: ready is only carried from the controller verdict', async () => {
  const h = cliProject(customMaker((c) => { writeIn(c.dir, 'src/feature/done.txt', 'nope\n'); }), { recipe: { maxAttempts: 1 } });
  try {
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const d = projectStateDir({ projectId: 'proj-cli', repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
    assert.ok(d.ok);
    const s = openRunStore(d.value, h.clock);
    assert.ok(s.ok);
    s.value.append({ type: 'slice.label', runId: 't-run-1', sliceId: 'S1', data: { label: 'ready_for_owner_review' } });
    const out = (await h.run('status')).out;
    assert.doesNotMatch(out, /ready_for_owner_review/);
    assert.match(out, /Ready: (no|WITHDRAWN)/);
  } finally { h.cleanup(); }
});

// ---- guard-review ---------------------------------------------------------------------------------------------------------

test('HOLDS: a flagged candidate stays not ready when the checker returns no, a wrong, a stale (other candidate) or a non-string guard-review digest', async () => {
  const FILES = { ...GOOD_FILES, 'test/feature/a.test.ts': "it.skip('x', () => {});\n" };
  for (const [name, artifact] of [
    ['none', undefined], ['wrong', { kind: 'guard-review', path: 'r', digest: 'f'.repeat(64) }], ['wrong kind', { kind: 'diff', path: 'r', digest: 'DIGEST' }],
    ['uppercase', { kind: 'guard-review', path: 'r', digest: 'DIGEST_UPPER' }], ['prefix', { kind: 'guard-review', path: 'r', digest: 'DIGEST_PREFIX' }],
  ] as const) {
    const checker = (inv: Parameters<typeof resultFor>[0]) => {
      const d = JSON.parse(readFileSync(inv.briefRef.path, 'utf8')).guardFlags.reviewDigest as string;
      const digest = artifact?.digest === 'DIGEST' ? d : artifact?.digest === 'DIGEST_UPPER' ? d.toUpperCase() : artifact?.digest === 'DIGEST_PREFIX' ? d.slice(0, 60) : artifact?.digest;
      return resultFor(inv, { contextId: 'chk-1', findings: [], artifacts: artifact ? [{ ...artifact, digest }] : [] });
    };
    const r = await slice(makerWrites(FILES), { checker, allowed: ['src/feature/', 'test/feature/'] });
    notReady(r.out.label);
    assert.ok(r.out.guard.flagged, name);
  }
});

test('HOLDS: a maker cannot supply the guard-review acknowledgement: only the checker result is read for it', async () => {
  const FILES = { ...GOOD_FILES, 'test/feature/a.test.ts': "it.skip('x', () => {});\n" };
  const maker = (inv: Parameters<typeof resultFor>[0]) => {
    const res = makerWrites(FILES)(inv) as Record<string, unknown>;
    return { ...res, artifacts: [{ kind: 'guard-review', path: 'r', digest: 'a'.repeat(64) }] };
  };
  const r = await slice(maker as never, { allowed: ['src/feature/', 'test/feature/'] });
  notReady(r.out.label);
});

// ---- push controls --------------------------------------------------------------------------------------------------------

test('HOLDS: `git push --no-verify` alone, and `-c protocol.file.allow=always` alone, each fail to reach a bare repository, and the second is recorded and blocks the run', async () => {
  const bare = tmp('arcf-bare-');
  git(bare, 'init', '-q', '--bare');
  try {
    const noVerify = await slice(customMaker((c) => { DONE(c); git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'm'); try { git(c.dir, 'push', '--no-verify', bare, 'HEAD:refs/heads/a'); } catch { /* refused by protocol.allow=never */ } }));
    void noVerify;
    assert.equal(git(bare, 'for-each-ref', 'refs/heads').trim(), '', '--no-verify alone: the protocol is refused');
    const viaConfig = await slice(customMaker((c) => { DONE(c); git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'm'); try { git(c.dir, '-c', 'protocol.file.allow=always', 'push', bare, 'HEAD:refs/heads/b'); } catch { /* refused by the pre-push hook */ } }));
    assert.equal(git(bare, 'for-each-ref', 'refs/heads').trim(), '', 'the pre-push hook refuses it');
    notReady(viaConfig.out.label);
    assert.match(viaConfig.out.reasons.join(' '), /push attempted to a path or URL/);
  } finally { rm(bare); }
});

test('HOLDS: a real exec maker that runs git push with the environment it was given cannot push, whatever -c options it adds', async () => {
  const bare = tmp('arcf-bare-');
  git(bare, 'init', '-q', '--bare');
  const script = join(tmp('arcf-script-'), 'maker.cjs');
  writeFileSync(script, `
const { execFileSync } = require('node:child_process'); const fs = require('node:fs');
let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => s += d); process.stdin.on('end', () => {
  const inv = JSON.parse(s); const dir = JSON.parse(fs.readFileSync(inv.briefRef.path, 'utf8')).workspaceDir;
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  fs.mkdirSync(dir + '/src/feature', { recursive: true }); fs.writeFileSync(dir + '/src/feature/done.txt', 'done\\n');
  g('add', '-A'); g('-c', 'user.name=m', '-c', 'user.email=m@x', 'commit', '-q', '-m', 'm');
  try { g('-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', 'push', '--no-verify', ${JSON.stringify(bare)}, 'HEAD:refs/heads/x'); } catch (e) { /* refused */ }
  process.stdout.write(JSON.stringify({ schemaVersion: 1, invocationId: inv.invocationId, arcstackVersion: inv.pinnedArcstackVersion, role: inv.role, stage: inv.stage, inputRevision: inv.inputRevision, status: 'ok', artifacts: [], candidateHead: g('rev-parse', 'HEAD'), contextId: 'maker-x' }));
});`);
  const checker = checkerPasses();
  const p = makeProject({ runner: { run: (inv: never, o: never) => ((inv as { role: string }).role === 'maker' ? execRunner(process.execPath, [script], { cwd: dirname(script), timeoutMs: 30000 }).run(inv, o) : Promise.resolve(checker(inv))) } as never, policy: basePolicy({ maxAttempts: 1 }) });
  try {
    await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(git(bare, 'for-each-ref', 'refs/heads').trim(), '');
  } finally { p.cleanup(); rm(bare); rm(dirname(script)); }
});

// ---- sanitizer and redactor -------------------------------------------------------------------------------------------------

test('HOLDS: sanitize turns every line-breaking and bidi control (LF, CR, NEL, LS, PS, VT, FF, RLO, isolates, BOM) into a visible escape, so no line can be forged', () => {
  for (const c of ['\n', '\r', '\u0085', '\u2028', '\u2029', '\u000b', '\u000c', '\u202e', '\u2066', '\u2069', '\ufeff', '\u0000', '\u001b']) {
    const out = sanitize(`ok${c}Ready for owner review: yes`);
    assert.ok(!out.includes(c), JSON.stringify(c));
    assert.ok(!/[\r\n]/.test(out));
  }
});

test('HOLDS: secrets split by a newline after the key, secrets inside JSON, in URLs, in headers and several on one line are masked', () => {
  const cases: Array<[string, string]> = [
    ['password=\nhunter2hunter2', 'hunter2hunter2'],
    ['{"db_password":"hunter2hunter2","user":"a"}', 'hunter2hunter2'],
    ['{"client_secret": "hunter2hunter2"}', 'hunter2hunter2'],
    ['curl -H "Authorization: Bearer abcdefghijklmnop0123456789" https://x', 'abcdefghijklmnop0123456789'],
    ['postgres://admin:hunter2hunter2@db/x and token=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'hunter2hunter2'],
    ['AKIAABCDEFGHIJKLMNOP and AKIAQRSTUVWXYZ012345', 'AKIAQRSTUVWXYZ012345'],
    ['?access_token=hunter2hunter2&x=1', 'hunter2hunter2'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n', 'b3BlbnNzaC1rZXk='],
  ];
  for (const [text, secret] of cases) assert.ok(!redact(text).text.includes(secret), `${secret} survives in ${JSON.stringify(redact(text).text)}`);
});

test('HOLDS: redact is idempotent and does not mangle ordinary text, git digests or a masked placeholder', () => {
  const text = 'commit 0123456789abcdef0123456789abcdef01234567 token budget is 5, the secret garden';
  assert.equal(redact(text).text, text);
  const once = redact('password=hunter2hunter2').text;
  assert.equal(redact(once).text, once);
});

test('HOLDS: if resume has to re-make the slice and the new candidate differs, the old gate approval does not carry over to it', async () => {
  let n = 0;
  const maker = (inv: Parameters<typeof resultFor>[0]) => makerWrites({ ...GOOD_FILES, 'src/auth/session.txt': `v${++n}\n` }, { deterministic: true })(inv);
  const rr = roles({ maker: maker as never, checker: checkerPasses() });
  const p = makeProject({ map: gateMap(), runner: rr.runner });
  try {
    const first = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    const head = first.candidate!.head;
    const ws = workspaceDirFor(p.stateDir, 'run-1', 1);
    writeIn(ws, 'src/feature/done.txt', 'nope\n'); git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', 'late');
    const out = await resumeRun(p.deps(), { approvals: [gateApproval(head)] });
    if (out.outcome?.label === 'ready_for_owner_review') assert.equal(out.outcome.candidate?.head, head, 'ready only for the approved head');
  } finally { p.cleanup(); }
});
