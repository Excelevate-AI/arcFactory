// N10 (WP3), through the real CLI: the approval key is created only by `arcfactory init`, recorded with its fingerprint, shown at approval,
// refused when it was not made by init, and reported by status and doctor. Real temp repo and state root; the only fake is the role runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { approvalKeyFile, createApprovalKey, openRunStore } from '../../src/store/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { exportProject, makeHarness, mapObject, recipeJson, stateDirFor, withRun } from './helpers.ts';
import type { Harness } from './helpers.ts';

const FP = /[0-9a-f]{16}/;
const keyOf = (h: Harness) => readFileSync(approvalKeyFile({ stateDir: stateDirFor(h) }), 'utf8').trim();
const logOf = (h: Harness) => {
  const s = openRunStore(stateDirFor(h), h.clock);
  assert.ok(s.ok);
  const r = s.value.read();
  assert.ok(r.ok);
  return r.value;
};
/** Everything a command printed, plus the private run log text: the places a key must never appear. */
function assertNoKey(h: Harness, key: string, ...printed: string[]): void {
  const log = join(stateDirFor(h), 'events.jsonl');
  for (const text of [...printed, ...h.out, ...h.err, existsSync(log) ? readFileSync(log, 'utf8') : '']) assert.equal(text.includes(key), false, 'the key bytes appear in output or the run log');
}

test('init creates the recipe and the approval key, prints the fingerprint and creation time, and records only the fingerprint', async () => {
  const h = makeHarness({ key: false });
  try {
    const r = await h.run('init', '--project', 'proj-cli', '--arcstack', '1.2.3');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /created: \.arcfactory\/project\.json/);
    const key = keyOf(h);
    const events = logOf(h).filter((e) => e.type === 'key.created');
    assert.equal(events.length, 1);
    const fp = String(events[0]!.data['fingerprint']);
    assert.match(fp, /^[0-9a-f]{16}$/);
    assert.notEqual(fp, key.slice(0, 16), 'a hash of the key, not its start');
    assert.match(r.out, new RegExp(`approval key created by arcfactory: fingerprint ${fp}, 2026-12-06T10:00:00.000Z`));
    assert.deepEqual(events[0]!.data, { fingerprint: fp, createdBy: 'arcfactory', createdAt: '2026-12-06T10:00:00.000Z' });
    assertNoKey(h, key, r.out, r.err);
  } finally { h.cleanup(); }
});

test('init with no flags creates the key once the recipe exists; without a recipe it is still a usage error; a second init changes nothing', async () => {
  const h = makeHarness({ key: false });
  try {
    assert.equal((await h.run('init')).code, 3);
    h.write('.arcfactory/project.json', recipeJson());
    const first = await h.run('init');
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /approval key created by arcfactory/);
    const again = await h.run('init');
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /approval key unchanged: fingerprint [0-9a-f]{16} was created by arcfactory/);
    assert.equal(logOf(h).filter((e) => e.type === 'key.created').length, 1);
  } finally { h.cleanup(); }
});

test('init refuses to adopt a key that no creation record names, says so plainly, offers --rotate-key, and leaves the key alone', async () => {
  const h = makeHarness({ key: false });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    assert.ok(createApprovalKey({ stateDir: stateDirFor(h), randomBytes: (n) => new Uint8Array(n).fill(0xab) }).ok, 'a process pre-created it');
    const r = await h.run('init');
    assert.equal(r.code, 1, r.out);
    const lines = r.err.split('\n');
    assert.match(lines[0]!, /^error: an approval key already exists \(fingerprint [0-9a-f]{16}\) and arcfactory did not create it: refusing to adopt it/);
    assert.match(lines[0]!, /not created by arcfactory init, or was replaced/);
    assert.equal(lines[1], 'stage: init');
    assert.equal(lines[2], 'work changed: no');
    assert.match(lines[4]!, /^next: Run "arcfactory init --rotate-key" /);
    assert.equal(keyOf(h), 'ab'.repeat(32));
    assert.equal(logOf(h).length, 0);
    assertNoKey(h, 'ab'.repeat(32), r.out, r.err);
  } finally { h.cleanup(); }
});

test('init --rotate-key keeps the old key aside, records the new one, and states that approvals signed by the old key become unverifiable', async () => {
  const h = withRun();
  try {
    exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const oldKey = keyOf(h);
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
    assert.deepEqual(JSON.parse((await h.run('status', '--json')).out).waiting, []);

    const rotated = await h.run('init', '--rotate-key');
    assert.equal(rotated.code, 0, rotated.err);
    assert.match(rotated.out, /approval key rotated: new fingerprint [0-9a-f]{16}/);
    assert.match(rotated.out, /old key kept at .*\.key\.replaced-/);
    assert.match(rotated.out, /Approvals signed by the old key now read as unverifiable/);
    const keysDir = dirname(approvalKeyFile({ stateDir: stateDirFor(h) }));
    const aside = readdirSync(keysDir).filter((n) => n.includes('.replaced-'));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(keysDir, aside[0]!), 'utf8').trim(), oldKey, 'renamed, never deleted');
    assert.notEqual(keyOf(h), oldKey);
    assert.equal(logOf(h).filter((e) => e.type === 'key.created').length, 2);

    // The earlier approval no longer settles anything: the item is waiting again and status says why.
    const status = JSON.parse((await h.run('status', '--json')).out) as { waiting: { id: string }[]; warnings: string[] };
    assert.deepEqual(status.waiting.map((w) => w.id), ['t-decision-1']);
    assert.ok(status.warnings.some((w) => /approval\.granted ignored: bad_signature/.test(w)), status.warnings.join(' | '));
    // A new approval under the new key verifies.
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
    assert.deepEqual(JSON.parse((await h.run('status', '--json')).out).waiting, []);
    assertNoKey(h, oldKey, rotated.out);
    assertNoKey(h, keyOf(h));
  } finally { h.cleanup(); }
});

test('approve without a key fails in the NFR-08 shape, names `arcfactory init`, creates no key and records nothing', async () => {
  const h = withRun({ key: false });
  try {
    exportProject(h);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const before = logOf(h).length;
    const r = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes');
    assert.equal(r.code, 1);
    const lines = r.err.split('\n');
    assert.match(lines[0]!, /^error: this project has no approval key/);
    assert.equal(lines[1], 'stage: approve');
    assert.equal(lines[2], 'work changed: no');
    assert.match(lines[4]!, /^next: .*arcfactory init/);
    assert.equal(existsSync(approvalKeyFile({ stateDir: stateDirFor(h) })), false);
    assert.equal(logOf(h).length, before);
    assert.equal(r.out.includes('approved:'), false);
  } finally { h.cleanup(); }
});

test('plan approve and packet export --as without a key fail the same way and create no key', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const h = makeHarness({ runner: r.runner, key: false });
  try {
    h.write('.arcfactory/project.json', recipeJson({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }] }));
    h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({ size: 'product', trustBoundaries: ['not_applicable: synthetic'] }), null, 2)}\n`);
    const plan = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(plan.code, 1, plan.out);
    assert.match(plan.err, /^error: this project has no approval key/);
    assert.match(plan.err, /\nstage: plan\nwork changed: no\n.*\nnext: .*arcfactory init/);
    assert.equal(existsSync(approvalKeyFile({ stateDir: stateDirFor(h) })), false);
    assert.equal(JSON.parse(readFileSync(join(h.repo.root, 'docs', 'arcfactory', 'map.json'), 'utf8')).approval, null, 'the map was not touched');
  } finally { h.cleanup(); }
  const h2 = withRun({ key: false });
  try {
    const dest = exportProject(h2);
    await h2.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const ex = await h2.run('packet', 'export', dest, '--as', 'richard', '--yes');
    assert.equal(ex.code, 1, ex.out);
    assert.match(ex.err, /^error: this project has no approval key/);
    assert.match(ex.err, /\nstage: export\nwork changed: no\n.*\nnext: .*arcfactory init/);
    assert.equal(existsSync(approvalKeyFile({ stateDir: stateDirFor(h2) })), false);
    assert.equal(existsSync(dest), false, 'nothing was exported');
  } finally { h2.cleanup(); }
});

test('approve and plan approve show the key fingerprint and when it was created, so a surprise is noticeable', async () => {
  const h = withRun();
  try {
    exportProject(h);
    const fp = String(logOf(h).find((e) => e.type === 'key.created')!.data['fingerprint']);
    h.clock.advance(60_000);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const declined = await h.run('approve', 't-decision-1', '--as', 'richard');
    assert.match(declined.out, new RegExp(`Approval key: ${fp}, created by arcfactory init at 2026-12-06T10:00:00\\.000Z`));
    const r = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`Approval key: ${fp}, created by arcfactory init at 2026-12-06T10:00:00\\.000Z`));
    assertNoKey(h, keyOf(h), r.out);
  } finally { h.cleanup(); }
  const h2 = makeHarness({ key: false });
  try {
    h2.write('.arcfactory/project.json', recipeJson());
    h2.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({ size: 'product', trustBoundaries: ['not_applicable: synthetic'] }), null, 2)}\n`);
    await h2.run('init');
    const fp = String(logOf(h2).find((e) => e.type === 'key.created')!.data['fingerprint']);
    const p = await h2.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(p.code, 0, p.err);
    assert.match(p.out, new RegExp(`Approval key: ${fp}, created by arcfactory init at 2026-12-06T10:00:00\\.000Z`));
  } finally { h2.cleanup(); }
});

test('an unrecorded key blocks approving (the repair is --rotate-key) and status reports it; recorded-key approvals are unaffected elsewhere', async () => {
  const h = withRun({ key: false });
  try {
    exportProject(h);
    assert.ok(createApprovalKey({ stateDir: stateDirFor(h), randomBytes: (n) => new Uint8Array(n).fill(0xcd) }).ok);
    await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    const r = await h.run('approve', 't-decision-1', '--as', 'richard', '--yes');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: the approval key was not created by arcfactory init, or was replaced/);
    assert.match(r.err, /\nnext: .*arcfactory init --rotate-key/);
    const ex = await h.run('packet', 'export', 'docs/arcfactory/packets', '--as', 'richard', '--yes');
    assert.equal(ex.code, 1, ex.out);
    assert.match(ex.err, /^error: the approval key was not created by arcfactory init, or was replaced/);
    assert.equal(existsSync(join(h.repo.root, 'docs/arcfactory/packets')), false, 'nothing was exported');
    const status = JSON.parse((await h.run('status', '--json')).out) as { warnings: string[] };
    assert.ok(status.warnings.some((w) => /approval key was not created by arcfactory init, or was replaced/.test(w) && /arcfactory init --rotate-key/.test(w)), status.warnings.join(' | '));
    assertNoKey(h, 'cd'.repeat(32), r.out, r.err);
  } finally { h.cleanup(); }
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

test('no path leaks the key: not the run log, status (text or json), the staged or exported packets, release, doctor, nor any error', async () => {
  const h = withRun();
  try {
    const dest = exportProject(h);
    const key = keyOf(h);
    const printed: string[] = [];
    const run = async (...argv: string[]) => { const r = await h.run(...argv); printed.push(r.out, r.err); return r; };
    await run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    await run('approve', 't-decision-1', '--as', 'richard', '--yes');
    assert.equal((await run('packet', 'export', dest, '--yes')).code, 0);
    await run('status'); await run('status', '--json', '--source'); await run('release', '--json'); await run('doctor'); await run('doctor', '--json');
    await run('approve', 'nope', '--as', 'richard', '--yes'); // an error path
    await run('init'); await run('init', '--rotate-key'); // and the rotation output
    const oldKey = key;
    for (const root of [stateDirFor(h), `${stateDirFor(h)}-workspaces`, dest]) {
      if (!existsSync(root)) continue;
      for (const f of filesUnder(root)) assert.equal(readFileSync(f).includes(oldKey), false, `${f} holds the key`);
    }
    for (const text of printed) assert.equal(text.includes(oldKey), false, 'a command printed the key');
    assertNoKey(h, keyOf(h));
  } finally { h.cleanup(); }
});
