import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openRunStore } from '../../src/store/index.ts';

function open() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcf-lock-'));
  const r = openRunStore(dir);
  assert.ok(r.ok);
  return { store: r.value, dir };
}
/** A pid that belonged to a real process that has already exited on this host. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '']);
  assert.ok(typeof r.pid === 'number' && r.pid > 0);
  return r.pid;
}

test('acquire creates an exclusive lock file; release removes it so it can be taken again', () => {
  const { store, dir } = open();
  const a = store.acquireWriterLock({ runId: 'r1', owner: 'rich' });
  assert.ok(a.ok);
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'writer.lock'), 'utf8'));
  assert.equal(info.runId, 'r1');
  assert.equal(info.owner, 'rich');
  assert.equal(info.pid, process.pid);

  a.value.release();
  assert.equal(fs.existsSync(path.join(dir, 'writer.lock')), false);
  assert.ok(store.acquireWriterLock({ runId: 'r2', owner: 'rich' }).ok);
});

test('a second acquire fails with an error naming the holder, even through a separately opened store', () => {
  const { store, dir } = open();
  assert.ok(store.acquireWriterLock({ runId: 'r1', owner: 'alice' }).ok);
  const other = openRunStore(dir);
  assert.ok(other.ok);
  const second = other.value.acquireWriterLock({ runId: 'r2', owner: 'bob' });
  assert.equal(second.ok, false);
  const msg = !second.ok ? second.errors.join() : '';
  assert.match(msg, /alice/);
  assert.match(msg, /r1/);
  assert.match(msg, new RegExp(String(process.pid)));
});

test('release is idempotent and never removes a lock someone else now holds', () => {
  const { store, dir } = open();
  const a = store.acquireWriterLock({ runId: 'r1', owner: 'alice' });
  assert.ok(a.ok);
  a.value.release();
  const b = store.acquireWriterLock({ runId: 'r2', owner: 'bob' });
  assert.ok(b.ok);
  a.value.release(); // stale handle: must not delete bob's lock
  assert.equal(fs.existsSync(path.join(dir, 'writer.lock')), true);
});

test('a lock held by a dead pid is reported stale, refused by default, and visible via inspectWriterLock', () => {
  const { store } = open();
  const pid = deadPid();
  assert.ok(store.acquireWriterLock({ runId: 'r1', owner: 'alice', pid }).ok);
  const status = store.inspectWriterLock();
  assert.equal(status.state, 'stale');
  assert.equal(status.state === 'stale' && status.holder.pid, pid);
  const second = store.acquireWriterLock({ runId: 'r2', owner: 'bob' });
  assert.equal(second.ok, false);
  assert.match(!second.ok ? second.errors.join() : '', /stale/);
  assert.match(!second.ok ? second.errors.join() : '', /takeOverStale/);
});

test('a live holder is reported held, and cannot be taken over even with takeOverStale', () => {
  const { store } = open();
  assert.ok(store.acquireWriterLock({ runId: 'r1', owner: 'alice' }).ok);
  assert.equal(store.inspectWriterLock().state, 'held');
  assert.equal(store.acquireWriterLock({ runId: 'r2', owner: 'bob', takeOverStale: true }).ok, false);
});

test('takeOverStale takes the lock and records a lock.acquired event noting the takeover', () => {
  const { store } = open();
  const pid = deadPid();
  store.acquireWriterLock({ runId: 'r1', owner: 'alice', pid });
  const t = store.acquireWriterLock({ runId: 'r2', owner: 'bob', takeOverStale: true });
  assert.ok(t.ok);
  assert.equal(store.inspectWriterLock().state, 'held');
  const events = store.read();
  assert.ok(events.ok);
  const acquired = events.value.filter((e) => e.type === 'lock.acquired');
  assert.equal(acquired.length, 2);
  const last = acquired[1]!;
  assert.equal(last.runId, 'r2');
  assert.equal(last.data.takeover, true);
  assert.deepEqual(last.data.previous, { runId: 'r1', owner: 'alice', pid });
  assert.equal(acquired[0]!.data.takeover, false);
});

test('release records lock.released; no lock reports free', () => {
  const { store } = open();
  assert.equal(store.inspectWriterLock().state, 'free');
  const a = store.acquireWriterLock({ runId: 'r1', owner: 'alice' });
  assert.ok(a.ok);
  a.value.release();
  const events = store.read();
  assert.ok(events.ok);
  assert.deepEqual(events.value.map((e) => e.type), ['lock.acquired', 'lock.released']);
  assert.equal(store.inspectWriterLock().state, 'free');
});

test('a lock file that is unreadable is reported as an error, not treated as free', () => {
  const { store, dir } = open();
  fs.writeFileSync(path.join(dir, 'writer.lock'), 'garbage');
  const r = store.acquireWriterLock({ runId: 'r1', owner: 'alice' });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.errors.join() : '', /unreadable/);
});

test('an unreadable lock file inspects as unreadable', () => {
  const { store, dir } = open();
  fs.writeFileSync(path.join(dir, 'writer.lock'), 'garbage');
  assert.equal(store.inspectWriterLock().state, 'unreadable');
});
