import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckDefinition, ProjectMap } from '../../src/domain/types.ts';
import { decideRequirements, describeRequirements, gatherRequirements } from '../../src/requirements/evidence.ts';
import type { RequirementsEvidence } from '../../src/requirements/evidence.ts';
import { requirementsDigest, validateRequirements } from '../../src/requirements/schema.ts';
import { rmRetry } from '../rm-retry.ts';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmRetry(dirs.pop()!); });
const FILE = { schemaVersion: 1, projectId: 'p', requirements: [{ id: 'FR-1', kind: 'functional', text: 'It works.' }, { id: 'AC-1', kind: 'acceptance', text: 'It is fast.' }] };
const digestOf = (raw: unknown): string => { const v = validateRequirements(raw); assert.ok(v.ok); return requirementsDigest(v.value); };
const checks: CheckDefinition[] = [{ id: 'unit', kind: 'test', command: 'node', args: [], timeoutMs: 1000, required: true }];
const mapOf = (over: Partial<ProjectMap> = {}): ProjectMap => ({
  projectId: 'p', revision: 1, job: 'build', size: 'feature', outcome: 'o', constraints: [], trustBoundaries: [], acceptance: [],
  slices: [{ id: 'S1', title: 't', goal: 'g', dependsOn: [], acceptanceIds: [], allowedPaths: ['src/'], allowedData: [], checkIds: ['unit'], owner: 'richard', covers: ['FR-1', 'AC-1'] }],
  approval: null, requirements: { file: 'docs/arcfactory/requirements.json' }, ...over,
});
const root = (raw: unknown = FILE): string => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-ev-'))); dirs.push(d);
  mkdirSync(join(d, 'docs', 'arcfactory'), { recursive: true });
  if (raw !== null) writeFileSync(join(d, 'docs', 'arcfactory', 'requirements.json'), typeof raw === 'string' ? raw : JSON.stringify(raw));
  return d;
};
const approval = (digest: string, over: Record<string, unknown> = {}) => ({ projectId: 'p', approver: 'richard', approvalId: 'rq-1', at: 't0', requirementsDigest: digest, seq: 7, ...over });
const ledger = (over: Record<string, unknown> = {}) => ({ requirementsApprovals: [], forgedRequirements: [], keyProblem: null, ...over }) as Parameters<typeof gatherRequirements>[0]['ledger'];
const gather = (repoRoot: string, l = ledger(), map = mapOf()) => gatherRequirements({ map, repoRoot, checks, ledger: l });

test('a map that does not opt in has no evidence', () => {
  const m = mapOf(); delete m.requirements;
  assert.equal(gather(root(), ledger(), m), null);
});

test('approved: the file is valid, covered, proved, and a signed record matches its digest', () => {
  const ev = gather(root(), ledger({ requirementsApprovals: [approval(digestOf(FILE))] }));
  assert.ok(ev && ev.state === 'approved');
  assert.equal(ev.digest, digestOf(FILE));
  assert.deepEqual(ev.approval, { approver: 'richard', approvalId: 'rq-1', at: 't0', seq: 7 });
  assert.deepEqual(ev.counts, { requirements: 2, covered: 2, proved: 2 });
  assert.equal(ev.content.requirements.length, 2);
});

test('whitespace and key-order edits keep the approval; a content edit makes it stale, naming the earlier approval', () => {
  const l = ledger({ requirementsApprovals: [approval(digestOf(FILE))] });
  const reordered = JSON.stringify({ requirements: [{ text: 'It is fast.', id: 'AC-1', kind: 'acceptance' }, { kind: 'functional', id: 'FR-1', text: 'It works.' }], projectId: 'p', schemaVersion: 1 }, null, 4).replace(/\n/g, '\r\n');
  assert.equal(gather(root(reordered), l)!.state, 'approved');
  const edited = { ...FILE, requirements: [{ id: 'FR-1', kind: 'functional', text: 'It works well.' }, FILE.requirements[1]] };
  const ev = gather(root(edited), l);
  assert.ok(ev && ev.state === 'stale');
  assert.equal(ev.approvedDigest, digestOf(FILE));
  assert.equal(ev.approvalId, 'rq-1');
});

test('not approved: no record at all; wrong-project and wrong-digest records are not approvals', () => {
  assert.equal(gather(root())!.state, 'not_approved');
  assert.equal(gather(root(), ledger({ requirementsApprovals: [approval(digestOf(FILE), { projectId: 'other' })] }))!.state, 'not_approved');
  assert.equal(gather(root(), ledger({ requirementsApprovals: [approval('f'.repeat(64))] }))!.state, 'stale');
});

test('forged: unsigned or unrecorded-key records are reported, never believed, and an exact valid approval still wins', () => {
  const forged = [{ seq: 3, claims: 'x', reason: 'bad_signature' }, { seq: 4, claims: 'y', reason: 'key_unrecorded' }];
  const ev = gather(root(), ledger({ forgedRequirements: forged }));
  assert.ok(ev && ev.state === 'forged');
  assert.match(ev.detail, /event 3 requirements\.approved \(bad_signature\)/);
  assert.match(ev.detail, /event 4 requirements\.approved \(key_unrecorded\)/);
  assert.equal(gather(root(), ledger({ forgedRequirements: forged, requirementsApprovals: [approval(digestOf(FILE))] }))!.state, 'approved');
  const keyed = gather(root(), ledger({ forgedRequirements: [forged[1]], keyProblem: 'the approval key was not created by arcfactory init, or was replaced (key 1)' }));
  assert.ok(keyed && keyed.state === 'forged');
  assert.match(keyed.detail, /was not created by arcfactory init/);
});

test('unreadable: missing, invalid JSON and invalid content each give a reason; problems come before any approval question', () => {
  const missing = gather(root(null));
  assert.ok(missing && missing.state === 'unreadable');
  assert.match(missing.detail, /docs\/arcfactory\/requirements\.json does not exist/);
  assert.equal(gather(root('{ nope'))!.state, 'unreadable');
  assert.equal(gather(root({ ...FILE, extra: 1 }))!.state, 'unreadable');
  const uncovered = mapOf({ slices: [{ ...mapOf().slices[0]!, covers: ['FR-1'] }] });
  const ev = gather(root(), ledger({ requirementsApprovals: [approval(digestOf(FILE))] }), uncovered);
  assert.ok(ev && ev.state === 'problems');
  assert.equal(ev.problems[0]!.code, 'uncovered');
});

const decide = (ev: RequirementsEvidence | undefined, map = mapOf()) => decideRequirements({ map, checks, evidence: ev });

test('decide: not used is always allowed; used needs approved evidence; absent evidence fails closed', () => {
  const unused = mapOf(); delete unused.requirements;
  assert.deepEqual(decide(undefined, unused), { allowed: true, used: false });
  const refused = decide(undefined);
  assert.ok(!refused.allowed);
  assert.equal(refused.state, 'not_supplied');
  assert.match(refused.error, /^requirements not approved, so no maker was started \(not_supplied\): /);
  const ok = gather(root(), ledger({ requirementsApprovals: [approval(digestOf(FILE))] }))!;
  assert.deepEqual(decide(ok), { allowed: true, used: true, evidence: ok });
});

test('decide: every refusal states the reason and one exact repair', () => {
  const cases: Array<[RequirementsEvidence, RegExp, RegExp]> = [
    [gather(root())!, /\(not_approved\): docs\/arcfactory\/requirements\.json \(digest [0-9a-f]{12}\) has no signed approval\.$/, /^Review docs\/arcfactory\/requirements\.json, then run "arcfactory requirements approve --as "<Name>"" as the owner/],
    [gather(root(), ledger({ requirementsApprovals: [approval('f'.repeat(64))] }))!, /\(stale\): docs\/arcfactory\/requirements\.json changed since it was approved \(its digest [0-9a-f]{12} no longer matches the signed approval rq-1 of ffffffffffff\)\.$/, /run "arcfactory requirements approve --as "<Name>"" again/],
    [gather(root(), ledger({ forgedRequirements: [{ seq: 3, claims: 'x', reason: 'bad_signature' }] }))!, /\(forged\): event 3 requirements\.approved \(bad_signature\) was ignored/, /requirements approve/],
    [gather(root(null))!, /\(unreadable\): docs\/arcfactory\/requirements\.json does not exist\.$/, /Fix docs\/arcfactory\/requirements\.json/],
    [gather(root(), ledger(), mapOf({ slices: [{ ...mapOf().slices[0]!, covers: ['FR-1'] }] }))!, /\(problems\): 1 problem: AC-1 is covered by no slice/, /Run "arcfactory requirements check"/],
  ];
  for (const [ev, error, repair] of cases) {
    const d = decide(ev);
    assert.ok(!d.allowed, ev.state);
    assert.match(d.error, error, ev.state);
    assert.match(d.repair, repair, ev.state);
    assert.equal(d.state, ev.state);
  }
});

test('decide re-checks the coverage itself: approved evidence for a map whose slices no longer cover everything is refused', () => {
  const ok = gather(root(), ledger({ requirementsApprovals: [approval(digestOf(FILE))] }))!;
  const d = decide(ok, mapOf({ slices: [{ ...mapOf().slices[0]!, covers: ['FR-1'] }] }));
  assert.ok(!d.allowed);
  assert.equal(d.state, 'problems');
});

test('describeRequirements gives one honest line per state', () => {
  const approved = gather(root(), ledger({ requirementsApprovals: [approval(digestOf(FILE))] }))!;
  assert.match(describeRequirements(approved).line, /^Requirements: 2 requirements, 2 covered, 2 proved; APPROVED by richard \(digest [0-9a-f]{12}, event 7\)/);
  assert.match(describeRequirements(gather(root())!).line, /NOT APPROVED/);
  assert.match(describeRequirements(gather(root(), ledger({ requirementsApprovals: [approval('f'.repeat(64))] }))!).line, /STALE/);
  assert.match(describeRequirements(undefined).line, /not checked/);
});
