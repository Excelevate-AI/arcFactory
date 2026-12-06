import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { checkerPasses, GOOD_FILES, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import type { HarnessOptions, Harness } from './helpers.ts';
import { makeHarness, mapObject, recipeJson } from './helpers.ts';

/** A project whose one required check passes only when the maker wrote src/feature/done.txt. */
function project(h: Harness, opts: { map?: Record<string, unknown>; recipe?: Record<string, unknown> } = {}): void {
  h.write('.arcfactory/project.json', recipeJson({
    checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }],
    ...opts.recipe,
  }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(opts.map ?? mapObject(), null, 2)}\n`);
}

function withRoles(over: Partial<HarnessOptions> = {}) {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  return { r, h: makeHarness({ runner: r.runner, ...over }) };
}

test('run drives the controller to ready_for_owner_review, prints the five-line report, labels the simulation, and exits 0', async () => {
  const { r, h } = withRoles();
  try {
    project(h);
    const out = await h.run('run', 'S1', '--yes-risk');
    assert.equal(out.code, 0, out.err + out.out);
    assert.match(out.out, /slice S1: ready_for_owner_review \(attempts: 1\)/);
    assert.match(out.out, /SIMULATED: the role runner is a labelled simulation; nothing here is observed\./);
    assert.match(out.out, /Report:\n  1\. Change:/);
    assert.match(out.out, /\n  5\. Next action:/);
    assert.match(out.out, /Candidate: [0-9a-f]{7} \(base [0-9a-f]{7}\)/);
    assert.match(out.out, /not accepted, merged or deployed/);
    assert.equal(r.calls.maker.length, 1);
    assert.equal(r.calls.checker.length, 1);
  } finally { h.cleanup(); }
});

test('run needs a typed yes on a terminal or --yes-risk, and shows what it will execute first', async () => {
  const { r, h } = withRoles();
  try {
    project(h);
    const refused = await h.run('run', 'S1');
    assert.equal(refused.code, 1);
    assert.match(refused.out, /Run slice S1 in guided mode on proj-cli\./);
    assert.match(refused.out, /Checks that will execute on this machine: unit/);
    assert.match(refused.err, /^error: run of slice S1 was not confirmed; nothing started\nstage: run\nwork changed: no\ncandidate: none\nnext: /);
    assert.equal(r.calls.maker.length, 0);
  } finally { h.cleanup(); }
  const tty = withRoles({ isTTY: true, answers: ['yes'] });
  try {
    project(tty.h);
    const ok = await tty.h.run('run', 'S1');
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /Type "yes" to confirm: /);
  } finally { tty.h.cleanup(); }
});

test('run without a configured role runner fails with the exact repair', async () => {
  const h = makeHarness({ noRunner: true });
  try {
    project(h);
    const r = await h.run('run', 'S1', '--yes-risk');
    assert.equal(r.code, 1);
    assert.equal(r.err, [
      'error: no role runner is configured',
      'stage: run',
      'work changed: no',
      'candidate: none',
      'next: Add "runner": {"command": "<executable>", "args": ["<script>"]} to .arcfactory/project.json; it must speak the arcStack bridge contract.',
      '',
    ].join('\n'));
  } finally { h.cleanup(); }
});

test('run refuses to launch a maker for an unapproved Product plan and exits 2', async () => {
  const { r, h } = withRoles();
  try {
    project(h, { map: mapObject({ size: 'product', trustBoundaries: ['not_applicable: no data crosses a boundary'] }) });
    const out = await h.run('run', 'S1', '--yes-risk');
    assert.equal(out.code, 2);
    assert.match(out.out, /slice S1: blocked \(attempts: 0\)/);
    assert.match(out.out, /product plan revision 1 is not approved/);
    assert.equal(r.calls.maker.length, 0);
    const approved = await h.run('plan', 'approve', '--as', 'richard', '--yes');
    assert.equal(approved.code, 0);
    const again = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    assert.equal(again.code, 0, again.out + again.err);
    assert.match(again.out, /mode: autonomous/);
  } finally { h.cleanup(); }
});

test('run rejects an unknown slice, an invalid mode and a missing slice id', async () => {
  const { h } = withRoles();
  try {
    project(h);
    assert.equal((await h.run('run')).code, 3);
    assert.equal((await h.run('run', 'S1', '--mode', 'reckless')).code, 3);
    const unknown = await h.run('run', 'S9', '--yes-risk');
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /^error: slice S9 is not in docs\/arcfactory\/map\.json \(slices: S1\)/);
  } finally { h.cleanup(); }
});

test('the recipe runner is used through execRunner when no runner is injected, and it never pushes', async () => {
  const h = makeHarness({ noRunner: true });
  try {
    h.write('tools/role-runner.mjs', 'process.stdout.write("not json")\n');
    project(h, { recipe: { runner: { command: process.execPath, args: ['tools/role-runner.mjs'], timeoutMs: 20000 } } });
    const r = await h.run('run', 'S1', '--yes-risk');
    assert.equal(r.code, 2, r.err + r.out);
    assert.match(r.out, /slice S1: blocked/);
    assert.equal(existsSync(join(h.repo.root, 'check-ran.marker')), false);
  } finally { h.cleanup(); }
});
