import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, mapJson, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { EVENT_LOG } from '../../src/cli/project.ts';
import { editFile, REQ_FILE, reqProject } from './helpers.ts';

// `doctor` reports the ledger read-only: ok when approved for the current content, warn with the one repair otherwise, and it never stops a run.

let h: Harness;
afterEach(() => h?.cleanup());

interface Item { id: string; status: string; message: string; repair?: string; blocksMaker?: boolean }
async function item(): Promise<{ item: Item | undefined; code: number; admit: boolean }> {
  const r = await h.run('doctor', '--json');
  const j = JSON.parse(r.out) as { items: Item[]; canAdmitMaker: boolean };
  return { item: j.items.find((i) => i.id === 'requirements'), code: r.code, admit: j.canAdmitMaker };
}

test('doctor: a project that does not opt in has no requirements item and prints exactly what it printed before', async () => {
  h = makeHarness();
  h.write('.arcfactory/project.json', recipeJson());
  h.write('docs/arcfactory/map.json', mapJson());
  const r = await h.run('doctor');
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.out, /requirements/i);
  assert.equal((await item()).item, undefined);
});

test('doctor: opted in and not approved warns with the one repair, and does not block or stop a maker', async () => {
  h = reqProject();
  const { item: i, code, admit } = await item();
  assert.equal(i!.status, 'warn');
  assert.equal(i!.blocksMaker, undefined);
  assert.match(i!.message, /Requirements: NOT APPROVED/);
  assert.match(i!.repair!, /arcfactory requirements approve --as/);
  assert.equal(code, 0, 'a warning never fails doctor');
  assert.equal(admit, true, 'and does not change whether a maker may be admitted (the run itself enforces it)');
  const text = await h.run('doctor');
  assert.match(text.out, /\[warn\] requirements: Requirements: NOT APPROVED/);
  assert.match(text.out, /\n  repair: .*arcfactory requirements approve/);
});

test('doctor: approved is ok and says who approved and how many requirements; an edit makes it warn again as stale', async () => {
  h = reqProject();
  assert.equal((await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk')).code, 0);
  let i = (await item()).item!;
  assert.equal(i.status, 'ok');
  assert.match(i.message, /APPROVED by richard/);
  assert.match(i.message, /2 requirements, 2 covered/);
  editFile(h, REQ_FILE, (t) => t.replace('says done', 'says finished'));
  i = (await item()).item!;
  assert.equal(i.status, 'warn');
  assert.match(i.message, /STALE/);
});

test('doctor: a broken ledger (missing file, uncovered requirement) warns and points at the check', async () => {
  h = reqProject({ file: null });
  const missing = (await item()).item!;
  assert.equal(missing.status, 'warn');
  assert.match(missing.repair!, /arcfactory requirements check/);
  h.cleanup();
  h = reqProject({ slice: { covers: ['FR-1'] } });
  const uncovered = (await item()).item!;
  assert.equal(uncovered.status, 'warn');
  assert.match(uncovered.message, /1 problem/);
  assert.match(uncovered.repair!, /arcfactory requirements check/);
});

test('doctor: read-only, nothing is appended to the run log and no state is created', async () => {
  h = reqProject();
  const log = join(stateDirFor(h), EVENT_LOG);
  const before = (() => { try { return readFileSync(log); } catch { return null; } })();
  await h.run('doctor');
  const after = (() => { try { return readFileSync(log); } catch { return null; } })();
  assert.deepEqual(after, before);
});
