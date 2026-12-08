import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { runSlice, workspaceDirFor } from '../../src/controller/index.ts';
import type { RunOutcome } from '../../src/controller/index.ts';
import type { Mode, ProjectMap } from '../../src/domain/types.ts';
import { resumeRun } from '../../src/recovery/index.ts';
import type { RequirementsEvidence } from '../../src/requirements/evidence.ts';
import { baseMap, checkerPasses, GOOD_FILES, makerWrites, makeProject, roles } from '../controller/harness.ts';
import { approvedEvidence, optedInMap, REQ_FILE } from './helpers.ts';

// Defense in depth, as for the boundary: a programmatic caller that bypasses the CLI still starts no maker when the map opts in and the
// requirements are not approved. The controller decides "required" from map.requirements; the caller can only supply evidence.

async function attempt(o: { map?: ProjectMap; evidence?: RequirementsEvidence | 'omit'; mode?: Mode }): Promise<{ out: RunOutcome; makerCalls: number; types: string[]; workspace: boolean; lock: string }> {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const map = o.map ?? optedInMap();
  const p = makeProject({ runner: r.runner, map, ...(o.mode ? { mode: o.mode } : {}) });
  try {
    const deps = o.evidence === 'omit' || o.evidence === undefined ? p.deps() : p.deps({ requirements: o.evidence });
    const out = await runSlice(deps, { sliceId: 'S1', runId: 'run-1' });
    return { out, makerCalls: r.calls.maker.length, types: p.types('run-1').filter((t) => !t.startsWith('lock.')), workspace: existsSync(workspaceDirFor(p.stateDir, 'run-1', 1)), lock: p.store.inspectWriterLock().state };
  } finally { p.cleanup(); }
}

test('controller: an opted-in map with the requirements evidence OMITTED fails closed, in guided and autonomous mode', async () => {
  for (const mode of ['guided', 'autonomous'] as const) {
    const { out, makerCalls, types, workspace, lock } = await attempt({ evidence: 'omit', mode });
    assert.equal(out.stopReason, 'requirements_not_approved', mode);
    assert.equal(out.label, 'blocked');
    assert.equal(makerCalls, 0, `${mode}: no maker`);
    assert.equal(workspace, false, `${mode}: no workspace`);
    assert.deepEqual(types, ['run.started', 'slice.label', 'run.finished'], 'the same three events every admission refusal appends');
    assert.equal(lock, 'free');
    assert.match(out.reasons.join(' | '), /requirements not approved, so no maker was started \(not_supplied\)/);
    assert.match(out.reasons.join(' | '), /arcfactory requirements check/);
  }
});

test('controller: every non-approved evidence state refuses, with its own reason and repair', async () => {
  const states: RequirementsEvidence[] = [
    { state: 'not_approved', path: REQ_FILE, digest: 'a'.repeat(64) },
    { state: 'stale', path: REQ_FILE, digest: 'a'.repeat(64), approvedDigest: 'b'.repeat(64), approvalId: 'rq-1' },
    { state: 'forged', path: REQ_FILE, digest: 'a'.repeat(64), detail: 'event 3 requirements.approved (bad_signature) was ignored', keyProblem: null },
    { state: 'unreadable', path: REQ_FILE, kind: 'missing', detail: `${REQ_FILE} does not exist` },
    { state: 'problems', path: REQ_FILE, digest: 'a'.repeat(64), problems: [{ code: 'uncovered', message: 'FR-2 is covered by no slice', repair: 'x' }] },
  ];
  for (const evidence of states) {
    const { out, makerCalls, workspace } = await attempt({ evidence });
    assert.equal(out.stopReason, 'requirements_not_approved', evidence.state);
    assert.equal(makerCalls, 0, evidence.state);
    assert.equal(workspace, false, evidence.state);
    assert.match(out.reasons.join(' | '), new RegExp(`\\(${evidence.state}\\)`), evidence.state);
  }
});

test('controller: approved evidence admits the maker and the run reaches ready for owner review', async () => {
  const { out, makerCalls } = await attempt({ evidence: approvedEvidence() });
  assert.notEqual(out.stopReason, 'requirements_not_approved');
  assert.equal(makerCalls, 1);
  assert.equal(out.label, 'ready_for_owner_review');
});

test('controller: the requirement is the map\'s own: a map that does not opt in needs no evidence, and a caller cannot declare it away', async () => {
  const plain = await attempt({ map: baseMap(), evidence: 'omit' });
  assert.equal(plain.makerCalls, 1);
  assert.notEqual(plain.out.stopReason, 'requirements_not_approved');
  const stray = await attempt({ map: baseMap(), evidence: { state: 'not_approved', path: REQ_FILE, digest: 'a'.repeat(64) } });
  assert.equal(stray.makerCalls, 1, 'evidence about a ledger the map does not use is ignored');
});

test('controller: approved evidence is re-checked against the map (a slice that no longer covers or proves a requirement is refused)', async () => {
  const content = { ...approvedEvidence().content, requirements: [...approvedEvidence().content.requirements, { id: 'FR-2', kind: 'quality' as const, text: 'It is fast.' }] };
  const { out, makerCalls } = await attempt({ evidence: approvedEvidence(content) });
  assert.equal(out.stopReason, 'requirements_not_approved');
  assert.equal(makerCalls, 0);
  assert.match(out.reasons.join(' | '), /\(problems\).*FR-2 is covered by no slice/);
});

test('controller: plan approval is still required independently, in both directions', async () => {
  const product = (): ProjectMap => optedInMap({ size: 'product', trustBoundaries: ['not_applicable: nothing crosses a boundary'] });
  // requirements approved, plan not: the plan refusal comes first
  const noPlan = await attempt({ map: product(), evidence: approvedEvidence() });
  assert.equal(noPlan.out.stopReason, 'plan_not_approved');
  assert.equal(noPlan.makerCalls, 0);
  // plan approved, requirements not
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const m = { ...product(), approval: { approvalId: 'a1', approver: 'richard', planRevision: 1, at: 't' } };
  const p = makeProject({ runner: r.runner, map: m });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.stopReason, 'requirements_not_approved');
    assert.equal(r.calls.maker.length, 0);
    const both = await runSlice(p.deps({ requirements: approvedEvidence() }), { sliceId: 'S1', runId: 'run-2' });
    assert.notEqual(both.stopReason, 'plan_not_approved');
    assert.notEqual(both.stopReason, 'requirements_not_approved');
    assert.equal(r.calls.maker.length, 1);
  } finally { p.cleanup(); }
});

test('controller: resume is gated the same way: a run that cannot show approved requirements launches nothing, and one that can continues', async () => {
  for (const [name, evidence, refused] of [['omitted', undefined, true], ['stale', { state: 'stale', path: REQ_FILE, digest: 'a'.repeat(64), approvedDigest: 'b'.repeat(64), approvalId: 'x' } as RequirementsEvidence, true], ['approved', approvedEvidence(), false]] as const) {
    const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
    const p = makeProject({ runner: r.runner, map: optedInMap() });
    try {
      p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: { mode: 'guided' } });
      const out = await resumeRun(p.deps(evidence ? { requirements: evidence } : {}));
      assert.equal(out.outcome?.stopReason === 'requirements_not_approved', refused, name);
      assert.equal(r.calls.maker.length, refused ? 0 : 1, name);
      assert.equal(existsSync(workspaceDirFor(p.stateDir, 'run-1', 1)), !refused, `${name}: workspace`);
      assert.equal(p.store.inspectWriterLock().state, 'free', name);
    } finally { p.cleanup(); }
  }
});
