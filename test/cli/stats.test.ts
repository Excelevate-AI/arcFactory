import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHarness, recipeJson, stateDirFor } from './helpers.ts';
import type { Harness } from './helpers.ts';
import { FORBIDDEN, LogBuilder } from '../stats/fabricate.ts';
import type { StatsReport } from '../../src/stats/index.ts';

const NOTHING_SENT = { runnerFactory: 0, runnerRun: 0, fetch: 0 };
const sha = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');

function withLog(h: Harness, text: string): string {
  h.write('.arcfactory/project.json', recipeJson());
  const dir = stateDirFor(h);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  writeFileSync(file, text);
  return file;
}
const treeOf = (dir: string): string[] => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : []);

test('stats on a project that has never run: nothing to report, exit 0, and no state directory is created', async () => {
  const h = makeHarness({ key: false });
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const r = await h.run('stats');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Nothing to report: the window holds no run/);
    assert.match(r.out, /Runs: 0/);
    assert.equal(existsSync(stateDirFor(h)), false, 'a read-only command must not create the state directory');
    assert.deepEqual(h.calls, NOTHING_SENT);
    const j = JSON.parse((await h.run('stats', '--json')).out) as StatsReport;
    assert.equal(j.schemaVersion, 1);
    assert.equal(j.runs.count, 0);
  } finally { h.cleanup(); }
});

test('stats reads the run log read-only: the log, the directory and the approval key are untouched, and text and JSON agree', async () => {
  const h = makeHarness();
  try {
    const b = new LogBuilder().run('S1', { repairs: 1, findings: ['major'], verdicts: ['fail', 'pass'] }).run('S2', { label: 'blocked', stop: 'blocked' });
    const file = withLog(h, b.text());
    const dir = stateDirFor(h);
    const before = { log: sha(file), tree: treeOf(dir), mtime: statSync(file).mtimeMs, keyTree: treeOf(join(h.stateRoot, 'arcfactory')) };
    const text = await h.run('stats');
    const json = await h.run('stats', '--json');
    assert.equal(text.code, 0, text.err);
    assert.equal(json.code, 0);
    assert.deepEqual({ log: sha(file), tree: treeOf(dir), mtime: statSync(file).mtimeMs, keyTree: treeOf(join(h.stateRoot, 'arcfactory')) }, before);
    const r = JSON.parse(json.out) as StatsReport;
    assert.equal(r.runs.count, 2);
    assert.equal(r.slices.readyForOwnerReview, 1);
    assert.equal(r.repairRounds.total, 1);
    assert.equal(r.checker.findings.total, 1);
    assert.match(text.out, /Runs: 2 \(2 finished, 0 started without a recorded finish\)/);
    assert.match(text.out, /reached ready_for_owner_review \(last label in the window\): 1/);
    assert.match(text.out, /Too few runs for any rate to mean anything: 1 slice reached ready_for_owner_review/);
    assert.match(text.out, /Window: the whole log \(events from 2026-12-01T09:00:00\.000Z to /);
    assert.equal(r.averages, null);
    assert.ok(!FORBIDDEN.test(text.out) && !FORBIDDEN.test(json.out));
    assert.deepEqual(h.calls, NOTHING_SENT);
  } finally { h.cleanup(); }
});

test('a log from real controller output keeps its meaning: the events a run writes are the ones stats reads', async () => {
  // The fabricated builder mirrors the controller's emit calls; this pins the vocabulary against the shipped types so a rename cannot slip past.
  const { KNOWN_EVENT_TYPES } = await import('../../src/stats/index.ts');
  const b = new LogBuilder().run('S1', { repairs: 1, grants: 1, resumes: 1, packs: [1] });
  for (const e of b.events) assert.ok((KNOWN_EVENT_TYPES as readonly string[]).includes(e.type), e.type);
});

test('a corrupt line is counted and reported, the rest is still counted, and the file is not repaired', async () => {
  const h = makeHarness({ key: false });
  try {
    const good = new LogBuilder().run('S1').run('S2').text();
    const lines = good.split('\n');
    const damaged = [...lines.slice(0, 3), '{"this is": not json', ...lines.slice(3)].join('\n') + '{"seq": 99, "ty';
    const file = withLog(h, damaged);
    const r = await h.run('stats');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /1 line could not be read as an event and was skipped and not counted/);
    assert.match(r.out, /\d+ bytes? at the end of the log are an unfinished write and were ignored/);
    assert.match(r.out, /Runs: 2 /);
    const j = JSON.parse((await h.run('stats', '--json')).out) as StatsReport;
    assert.equal(j.log.corruptLines, 1);
    assert.ok(j.log.tornBytes > 0);
    assert.equal(readFileSync(file, 'utf8'), damaged, 'the log was not repaired');
  } finally { h.cleanup(); }
});

test('a log with a sequence gap (another version, a hand edit) is still read, and an unknown event type is reported not counted', async () => {
  const h = makeHarness({ key: false });
  try {
    const b = new LogBuilder().run('S1');
    b.add('future.thing', 'run-S1', {}, 'S1');
    b.events.splice(1, 1);
    withLog(h, b.text());
    const r = await h.run('stats');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /1 event of a type this version does not know/);
    assert.match(r.out, /Runs: 1 /);
  } finally { h.cleanup(); }
});

test('--since filters the window, and a bad date is a usage error', async () => {
  const h = makeHarness({ key: false });
  try {
    withLog(h, new LogBuilder().run('S1').run('S2').run('S3').text());
    const all = JSON.parse((await h.run('stats', '--json')).out) as StatsReport;
    const some = JSON.parse((await h.run('stats', '--since', '2026-12-01T09:10:00Z', '--json')).out) as StatsReport;
    assert.equal(all.runs.count, 3);
    assert.ok(some.runs.count < 3);
    assert.equal(some.window.since, '2026-12-01T09:10:00.000Z');
    assert.equal(JSON.parse((await h.run('stats', '--since', '2026-12-02', '--json')).out).runs.count, 0);
    assert.match((await h.run('stats', '--since', '2026-12-01')).out, /Window: since 2026-12-01T00:00:00\.000Z/);
    for (const bad of ['yesterday', '2026-13-45', '', '12/01/2026', '2026-12-01; rm']) {
      const r = await h.run('stats', '--since', bad);
      assert.equal(r.code, 3, bad);
      assert.match(r.err, /--since must be a date/);
    }
    assert.equal((await h.run('stats', '--bogus')).code, 3);
    assert.equal((await h.run('stats', 'extra')).code, 3);
    assert.equal((await h.run('stats', '--project', '')).code, 3);
  } finally { h.cleanup(); }
});

test('--project reads another repository\'s log, from anywhere', async () => {
  const h = makeHarness({ key: false });
  const away = mkdtempSync(join(tmpdir(), 'arcf-stats-away-'));
  try {
    withLog(h, new LogBuilder().run('S1').run('S2').text());
    h.io.cwd = away;
    const without = await h.run('stats');
    assert.equal(without.code, 1);
    assert.match(without.err, /^error: .* is not inside a Git work tree/);
    const r = await h.run('stats', '--project', h.repo.root, '--json');
    assert.equal(r.code, 0, r.err);
    assert.equal((JSON.parse(r.out) as StatsReport).runs.count, 2);
  } finally { h.io.cwd = h.repo.root; h.cleanup(); rmSync(away, { recursive: true, force: true }); }
});

test('a project with no recipe fails in the five-line shape and prints no numbers', async () => {
  const h = makeHarness({ key: false });
  try {
    const r = await h.run('stats');
    assert.equal(r.code, 1);
    assert.match(r.err, /stage: stats\nwork changed: no\n/);
    assert.equal(r.out, '');
  } finally { h.cleanup(); }
});

test('five ready slices in a real log file: the averages appear, with no forbidden word', async () => {
  const h = makeHarness({ key: false });
  try {
    const b = new LogBuilder();
    for (const s of ['A', 'B', 'C', 'D', 'E']) b.run(s, { repairs: s === 'A' ? 2 : 0, packs: [1000] });
    withLog(h, b.text());
    const r = await h.run('stats');
    assert.match(r.out, /Averages over the 5 slices that reached ready/);
    assert.match(r.out, /repair rounds per ready slice: 0\.4\n/);
    assert.ok(!/Too few runs/.test(r.out));
    assert.ok(!FORBIDDEN.test(r.out));
    assert.match(r.out, /before and after measurement/);
  } finally { h.cleanup(); }
});

test('stats --help describes the command, the threshold and the comparison note', async () => {
  const h = makeHarness({ key: false });
  try {
    const r = await h.run('stats', '--help');
    assert.equal(r.code, 0);
    assert.ok(r.out.startsWith('usage: arcfactory stats [--json] [--project <path>] [--since <date>]'));
    assert.match(r.out, /fewer than 5 slices/);
    assert.match(r.out, /before and after/);
    assert.ok(!FORBIDDEN.test(r.out));
  } finally { h.cleanup(); }
});
