import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTACKS_SCHEMA } from '../../src/attacks/index.ts';
import { USAGE } from '../../src/cli/main.ts';
import { makeHarness } from '../cli/helpers.ts';
import { controlDoesNotBreach, erroring, guardAbsent, wellGuarded } from './doubles.ts';

test('attacks is in the usage text and answers --help with its own usage', async () => {
  assert.match(USAGE, /attacks \[--json\] \[--only <id>\]/);
  const h = makeHarness();
  try {
    const r = await h.run('attacks', '--help');
    assert.equal(r.code, 0);
    assert.ok(r.out.startsWith('usage: arcfactory attacks'));
    assert.match(r.out, /VACUOUS and ERROR are never counted as a pass/);
  } finally { h.cleanup(); }
});

test('the shipped attacks: exit 0, and the plain output says per attack what it tries, both runs and what it does not show', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('attacks');
    assert.equal(r.code, 0, r.out + r.err);
    for (const needle of ['A01 ', 'A11 ', 'tries:', 'control:', 'control run:', 'shipped run:', 'does NOT show:', 'BLOCKED', 'Every selected attack was blocked.', 'Release Gate 4 is not met']) {
      assert.ok(r.out.includes(needle), `missing ${needle}`);
    }
    assert.ok(!/BREACHED:|VACUOUS:|ERROR:/.test(r.out.replace(/; \d+ BREACHED; \d+ VACUOUS; \d+ ERROR/, '')), 'no non-blocked line');
    assert.match(r.out, /\d+ of \d+ BLOCKED; 0 BREACHED; 0 VACUOUS; 0 ERROR\./);
  } finally { h.cleanup(); }
});

test('--json prints the arcfactory.attacks/1 schema, and --only runs just the one attack', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('attacks', '--json', '--only', 'A07');
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out) as { schema: string; summary: { total: number; allBlocked: boolean }; results: { id: string; status: string; control: { kind: string }; controlRun: { signals: Record<string, boolean> }; shippedRun: { signals: Record<string, boolean> } }[] };
    assert.equal(j.schema, ATTACKS_SCHEMA);
    assert.deepEqual(j.results.map((x) => [x.id, x.status]), [['A07', 'BLOCKED']]);
    assert.equal(j.summary.total, 1);
    assert.ok(Object.values(j.results[0]!.controlRun.signals).every(Boolean));
    assert.ok(Object.values(j.results[0]!.shippedRun.signals).every((v) => v === false));
  } finally { h.cleanup(); }
});

test('an unknown --only and an unknown flag are usage errors (exit 3), and nothing runs', async () => {
  const h = makeHarness();
  try {
    const a = await h.run('attacks', '--only', 'A99');
    assert.equal(a.code, 3);
    assert.match(a.err, /unknown attack "A99"/);
    assert.equal(a.out, '');
    assert.equal((await h.run('attacks', '--frob')).code, 3);
    assert.equal((await h.run('attacks', 'extra')).code, 3);
  } finally { h.cleanup(); }
});

test('an attack whose guard is truly absent in a test double: BREACHED in the output, exit 1', async () => {
  const h = makeHarness();
  try {
    h.io.attacks = [wellGuarded, guardAbsent];
    const r = await h.run('attacks');
    assert.equal(r.code, 1);
    assert.match(r.out, /D01 double-guard-absent: BREACHED/);
    assert.match(r.out, /D04 double-blocked: BLOCKED/);
    assert.match(r.out, /1 of 2 BLOCKED; 1 BREACHED/);
    assert.ok(!r.out.includes('Every selected attack was blocked.'));
  } finally { h.cleanup(); }
});

test('VACUOUS and ERROR fail the run too (exit 1) and are named as such, never as a pass', async () => {
  const h = makeHarness();
  try {
    h.io.attacks = [controlDoesNotBreach];
    const v = await h.run('attacks');
    assert.equal(v.code, 1);
    assert.match(v.out, /D02 double-vacuous: VACUOUS/);
    assert.match(v.out, /not a pass/);
    h.io.attacks = [erroring];
    const e = await h.run('attacks', '--json');
    assert.equal(e.code, 1);
    const j = JSON.parse(e.out) as { summary: { error: number; allBlocked: boolean }; results: { status: string; shippedRun: { ok: boolean; error?: string } }[] };
    assert.equal(j.summary.error, 1);
    assert.equal(j.summary.allBlocked, false);
    assert.equal(j.results[0]!.status, 'ERROR');
    assert.equal(j.results[0]!.shippedRun.ok, false);
  } finally { h.cleanup(); }
});

test('attacks needs no project, no Docker and no network: it runs from a directory that is not a repository', async () => {
  const h = makeHarness();
  try {
    h.io.cwd = h.stateRoot;
    h.io.fetch = (() => { throw new Error('the network must not be used'); }) as typeof fetch;
    const r = await h.run('attacks', '--only', 'A01');
    assert.equal(r.code, 0, r.err);
  } finally { h.cleanup(); }
});
