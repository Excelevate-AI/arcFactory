import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { runSlice } from '../../src/controller/index.ts';
import type { RunOutcome } from '../../src/controller/index.ts';
import type { BoundaryEvidence } from '../../src/boundary/enforce.ts';
import type { Mode, RepositoryClass } from '../../src/domain/types.ts';
import { resumeRun } from '../../src/recovery/index.ts';
import { workspaceDirFor } from '../../src/controller/index.ts';
import { basePolicy, checkerPasses, GOOD_FILES, makerWrites, makeProject, MET_BOUNDARY, roles } from '../controller/harness.ts';

// WP5 rule 3: defense in depth. A programmatic caller that bypasses the CLI still cannot start a maker when the run needs a receipt
// and it holds none, and one that supplies nothing is treated as holding nothing (the way an omitted planApprovals admits nothing).

const NOT_MET: BoundaryEvidence = { verified: false, reason: 'none', detail: 'no boundary receipt has been recorded for this project. Run "arcfactory boundary-check" to measure this runner configuration.' };

async function attempt(o: { mode: Mode; repositoryClass?: RepositoryClass; boundary?: BoundaryEvidence | 'omit' }): Promise<{ out: RunOutcome; makerCalls: number; types: string[]; workspaceExists: boolean; lock: string }> {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, mode: o.mode, policy: basePolicy(o.repositoryClass ? { repositoryClass: o.repositoryClass } : {}) });
  try {
    const deps = o.boundary === 'omit' ? p.deps({ boundary: undefined }) : p.deps(o.boundary ? { boundary: o.boundary } : {});
    const out = await runSlice(deps, { sliceId: 'S1', runId: 'run-1' });
    return { out, makerCalls: r.calls.maker.length, types: p.types('run-1').filter((t) => !t.startsWith('lock.')), workspaceExists: existsSync(workspaceDirFor(p.stateDir, 'run-1', 1)), lock: p.store.inspectWriterLock().state };
  } finally { p.cleanup(); }
}

test('controller: autonomous mode with no receipt refuses at admission: no maker, no workspace, the same three events every refusal appends', async () => {
  const { out, makerCalls, types, workspaceExists, lock } = await attempt({ mode: 'autonomous', boundary: NOT_MET });
  assert.equal(out.stopReason, 'boundary_not_verified');
  assert.equal(out.label, 'blocked');
  assert.equal(out.candidate, null);
  assert.equal(out.attempts, 0);
  assert.equal(makerCalls, 0);
  assert.equal(workspaceExists, false, 'no workspace was created');
  assert.deepEqual(types, ['run.started', 'slice.label', 'run.finished'], 'nothing beyond what the plan-approval refusal also appends');
  assert.equal(lock, 'free');
  const text = out.reasons.join(' | ');
  assert.match(text, /boundary not verified, so no maker was started \(none\)/);
  assert.match(text, /autonomous mode/);
  assert.match(text, /arcfactory boundary-check --yes-risk/);
});

test('controller: programmatic runSlice with the boundary dep OMITTED fails closed in autonomous mode, and in guided mode for internal, client and public', async () => {
  for (const [mode, repositoryClass] of [['autonomous', undefined], ['autonomous', 'fictional'], ['guided', 'internal'], ['guided', 'client'], ['guided', 'public']] as const) {
    const { out, makerCalls } = await attempt({ mode, ...(repositoryClass ? { repositoryClass } : {}), boundary: 'omit' });
    assert.equal(out.stopReason, 'boundary_not_verified', `${mode} ${String(repositoryClass)}`);
    assert.equal(makerCalls, 0, `${mode} ${String(repositoryClass)}`);
    assert.match(out.reasons.join(' | '), /\(not_supplied\)/);
  }
});

test('controller: the requirement is the controller\'s own (mode and the policy class), not something a caller can declare away', async () => {
  // A caller can only supply evidence. There is no field that says "not required"; what it sends is judged against ITS mode and class.
  const { out, makerCalls } = await attempt({ mode: 'guided', repositoryClass: 'client', boundary: NOT_MET });
  assert.equal(out.stopReason, 'boundary_not_verified');
  assert.equal(makerCalls, 0);
  assert.match(out.reasons.join(' | '), /repositoryClass "client"/);
});

test('controller: guided mode on a fictional or undeclared repository launches without a receipt (omitted or not verified)', async () => {
  for (const repositoryClass of [undefined, 'fictional'] as const) for (const boundary of ['omit', NOT_MET] as const) {
    const { out, makerCalls } = await attempt({ mode: 'guided', ...(repositoryClass ? { repositoryClass } : {}), boundary });
    assert.notEqual(out.stopReason, 'boundary_not_verified', `${String(repositoryClass)} ${typeof boundary === 'string' ? boundary : 'not met'}`);
    assert.equal(makerCalls, 1);
  }
});

test('controller: verified evidence admits the maker in every mode and class', async () => {
  for (const [mode, repositoryClass] of [['autonomous', undefined], ['autonomous', 'client'], ['guided', 'internal'], ['guided', 'public']] as const) {
    const { out, makerCalls } = await attempt({ mode, ...(repositoryClass ? { repositoryClass } : {}), boundary: MET_BOUNDARY });
    assert.notEqual(out.stopReason, 'boundary_not_verified', `${mode} ${String(repositoryClass)}`);
    assert.equal(makerCalls, 1, `${mode} ${String(repositoryClass)}`);
  }
});

test('controller: resume is gated the same way (resume launches roles): a run that cannot show a receipt launches nothing, and one that can continues', async () => {
  for (const [name, boundary, refused] of [['no receipt supplied', undefined, true], ['not verified', NOT_MET, true], ['verified', MET_BOUNDARY, false]] as const) {
    const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner, mode: 'autonomous' });
    try {
      p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: { mode: 'autonomous' } });
      const out = await resumeRun(p.deps({ boundary }));
      assert.equal(out.outcome?.stopReason === 'boundary_not_verified', refused, name);
      assert.equal(r.calls.maker.length, refused ? 0 : 1, name);
      assert.equal(existsSync(workspaceDirFor(p.stateDir, 'run-1', 1)), !refused, `${name}: workspace`);
      assert.equal(p.store.inspectWriterLock().state, 'free', name);
    } finally { p.cleanup(); }
  }
});
