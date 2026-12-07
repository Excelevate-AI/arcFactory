import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRunLogReadOnly, openRunStore } from '../../src/store/index.ts';
import type { Clock } from '../../src/domain/types.ts';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arcf-store-'));
}
function fixedClock(...isos: string[]): Clock {
  let i = 0;
  return { now: () => new Date(isos[Math.min(i++, isos.length - 1)] as string) };
}
function open(dir: string, clock?: Clock) {
  const r = openRunStore(dir, clock);
  assert.ok(r.ok, r.ok ? '' : r.errors.join());
  return r.value;
}

test('append assigns 1-based gap-free seq and clock ts, and read returns them in order', () => {
  const dir = tmp();
  const store = open(dir, fixedClock('2026-12-06T10:00:00.000Z', '2026-12-06T10:00:01.000Z'));
  const a = store.append({ type: 'run.started', runId: 'r1', data: { job: 'build' } });
  const b = store.append({ type: 'note', runId: 'r1', sliceId: 'S1', data: { text: 'hi' } });
  assert.equal(a.seq, 1);
  assert.equal(a.ts, '2026-12-06T10:00:00.000Z');
  assert.equal(b.seq, 2);
  assert.equal(b.ts, '2026-12-06T10:00:01.000Z');
  const read = store.read();
  assert.ok(read.ok);
  assert.deepEqual(read.value, [a, b]);
});

test('events survive reopening and seq continues without a gap', () => {
  const dir = tmp();
  open(dir).append({ type: 'run.started', runId: 'r1', data: {} });
  const again = open(dir);
  const e = again.append({ type: 'note', runId: 'r1', data: {} });
  assert.equal(e.seq, 2);
  const read = again.read();
  assert.ok(read.ok);
  assert.deepEqual(read.value.map((x) => x.seq), [1, 2]);
});

test('the log is JSONL named events.jsonl: one event per line', () => {
  const dir = tmp();
  open(dir).append({ type: 'note', runId: 'r1', data: { text: 'a\nb' } });
  const raw = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.equal(raw.split('\n').length, 2); // one line + trailing newline; embedded newline is escaped
  assert.equal(JSON.parse(raw.trim()).data.text, 'a\nb');
});

test('readRun returns only that run, still in order', () => {
  const store = open(tmp());
  store.append({ type: 'run.started', runId: 'r1', data: {} });
  store.append({ type: 'run.started', runId: 'r2', data: {} });
  store.append({ type: 'note', runId: 'r1', data: {} });
  const r = store.readRun('r1');
  assert.ok(r.ok);
  assert.deepEqual(r.value.map((e) => e.seq), [1, 3]);
});

test('a torn final line is ignored on read and truncated on the next open, keeping earlier events', () => {
  const dir = tmp();
  const store = open(dir);
  store.append({ type: 'run.started', runId: 'r1', data: {} });
  store.append({ type: 'note', runId: 'r1', data: {} });
  // simulate a crash mid-write: half an event, no newline
  fs.appendFileSync(path.join(dir, 'events.jsonl'), '{"seq":3,"ts":"2026-12-06T1');

  const stillOpen = store.read();
  assert.ok(stillOpen.ok);
  assert.deepEqual(stillOpen.value.map((e) => e.seq), [1, 2]);

  const reopened = open(dir);
  assert.ok(reopened.repairedBytes > 0);
  const next = reopened.append({ type: 'note', runId: 'r1', data: {} });
  assert.equal(next.seq, 3);
  const read = reopened.read();
  assert.ok(read.ok);
  assert.deepEqual(read.value.map((e) => e.seq), [1, 2, 3]);
  const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 3);
  lines.forEach((l) => JSON.parse(l)); // every line is whole JSON again
});

test('a torn first line leaves an empty, usable log', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"seq":1,"ty');
  const store = open(dir);
  assert.equal(store.append({ type: 'note', runId: 'r1', data: {} }).seq, 1);
});

test('a corrupt line in the middle is an error, not silently skipped', () => {
  const dir = tmp();
  const store = open(dir);
  store.append({ type: 'note', runId: 'r1', data: {} });
  store.append({ type: 'note', runId: 'r1', data: {} });
  store.append({ type: 'note', runId: 'r1', data: {} });
  const file = path.join(dir, 'events.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[1] = '{"seq":2,"ts":"x","type":"no';
  fs.writeFileSync(file, lines.join('\n'));

  const reopen = openRunStore(dir);
  assert.equal(reopen.ok, false);
  assert.match(!reopen.ok ? reopen.errors.join() : '', /line 2/);
  const read = store.read();
  assert.equal(read.ok, false);
});

test('a seq gap or duplicate is reported as corruption', () => {
  const dir = tmp();
  const store = open(dir);
  store.append({ type: 'note', runId: 'r1', data: {} });
  store.append({ type: 'note', runId: 'r1', data: {} });
  const file = path.join(dir, 'events.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, [lines[0], lines[0], ''].join('\n')); // duplicate seq 1
  const r = openRunStore(dir);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.errors.join() : '', /seq/);
});

test('openRunLogReadOnly reads events and the lock state without creating, repairing, or locking anything', () => {
  const dir = path.join(tmp(), 'state');
  const absent = openRunLogReadOnly(dir);
  const none = absent.read();
  assert.ok(none.ok);
  assert.deepEqual(none.value, []);
  assert.deepEqual(absent.inspectWriterLock(), { state: 'free' });
  assert.equal(fs.existsSync(dir), false, 'a read-only open must not create the state directory');

  const store = open(dir);
  store.append({ type: 'run.started', runId: 'r1', data: {} });
  store.append({ type: 'note', runId: 'r1', data: { text: 'hi' } });
  const lock = store.acquireWriterLock({ runId: 'r1', owner: 'richard' });
  assert.ok(lock.ok);
  const file = path.join(dir, 'events.jsonl');
  fs.appendFileSync(file, '{"seq":4,"ty'); // torn tail
  const before = fs.readFileSync(file);

  const ro = openRunLogReadOnly(dir);
  const read = ro.read();
  assert.ok(read.ok);
  assert.deepEqual(read.value.map((e) => e.type), ['run.started', 'note', 'lock.acquired']);
  const st = ro.inspectWriterLock();
  assert.equal(st.state, 'held');
  assert.deepEqual(fs.readFileSync(file), before, 'the torn tail is ignored, never cut');
  lock.value.release();
});

test('openRunLogReadOnly refuses a corrupt log instead of skipping lines', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'events.jsonl'), 'not json\n');
  assert.equal(openRunLogReadOnly(dir).read().ok, false);
});
