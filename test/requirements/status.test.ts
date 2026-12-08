import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus, renderStatus, statusAsJson } from '../../src/status/index.ts';
import type { ProjectMap } from '../../src/domain/types.ts';
import type { RequirementsEvidence } from '../../src/requirements/evidence.ts';
import { requirementsDigest } from '../../src/requirements/schema.ts';
import { approving, log, map as baseMap, NOW, policy } from '../status/fixtures.ts';

const FILE = { schemaVersion: 1 as const, projectId: 'proj-alpha', requirements: [{ id: 'FR-1', kind: 'functional' as const, text: 'It works.' }, { id: 'NFR-1', kind: 'quality' as const, text: 'It is quick.' }] };
const used = (covers: Record<string, string[]> = { S1: ['FR-1'], S2: ['NFR-1'] }): ProjectMap => ({
  ...baseMap, requirements: { file: 'docs/arcfactory/requirements.json' },
  slices: baseMap.slices.map((s) => (covers[s.id] ? { ...s, covers: covers[s.id]! } : s)),
});
const approved: RequirementsEvidence = {
  state: 'approved', path: 'docs/arcfactory/requirements.json', digest: requirementsDigest(FILE), content: FILE, counts: { requirements: 2, covered: 2, proved: 2 },
  approval: { approver: 'richard', approvalId: 'rq-1', at: '2026-12-05T09:00:00.000Z', seq: 12 },
};
const status = (m: ProjectMap, requirements?: RequirementsEvidence) => projectStatus({ map: m, policy, events: approving(log().events, m), now: NOW, ...(requirements ? { requirements } : {}) });

test('unused: the model has no requirements block and the screen has no Requirements line (byte-identical to before)', () => {
  const m = status(baseMap);
  assert.equal('requirements' in m, false);
  assert.doesNotMatch(renderStatus(m), /Requirements/);
  assert.doesNotMatch(statusAsJson(m), /requirements|covers/);
});

test('used and approved: the line counts requirements, covered, proved, the approver, the digest, the event and the key', () => {
  const m = status(used(), approved);
  assert.deepEqual(m.requirements, {
    state: 'approved', path: 'docs/arcfactory/requirements.json', counts: { requirements: 2, covered: 2, proved: 2 }, approver: 'richard', digest: approved.digest.slice(0, 12),
    line: m.requirements!.line, key: m.requirements!.key, source: 'event 12',
  });
  assert.match(m.requirements!.line, /^Requirements: 2 requirements, 2 covered, 2 proved; APPROVED by richard \(digest [0-9a-f]{12}, event 12\)/);
  const text = renderStatus(m);
  assert.match(text.replace(/\s+/g, ' '), /Requirements: 2 requirements, 2 covered, 2 proved; APPROVED by richard/);
  assert.match(text.replace(/\s+/g, ' '), /\[source: event 12\]/);
  assert.match(JSON.parse(statusAsJson(m)).requirements.state, /approved/);
});

test('used but not approved, stale, forged, or no evidence: each says so, and the next action asks for the approval', () => {
  const cases: Array<[RequirementsEvidence | undefined, RegExp]> = [
    [{ state: 'not_approved', path: 'docs/arcfactory/requirements.json', digest: approved.digest }, /NOT APPROVED/],
    [{ state: 'stale', path: 'docs/arcfactory/requirements.json', digest: approved.digest, approvedDigest: 'f'.repeat(64), approvalId: 'rq-1' }, /STALE/],
    [{ state: 'forged', path: 'docs/arcfactory/requirements.json', digest: approved.digest, detail: 'event 3 requirements.approved (bad_signature) was ignored', keyProblem: null }, /a record did not verify/],
    [undefined, /not checked/],
  ];
  for (const [ev, re] of cases) {
    const m = status(used(), ev);
    assert.match(m.requirements!.line, re);
    assert.match(renderStatus(m), /Requirements:/);
  }
  const stale = status(used(), { state: 'stale', path: 'p.json', digest: 'a'.repeat(64), approvedDigest: 'b'.repeat(64), approvalId: 'x' });
  assert.match(stale.next.action, /approve it with "arcfactory requirements approve --as <Name>"/);
  const unreadable = status(used(), { state: 'unreadable', path: 'p.json', kind: 'missing', detail: 'p.json does not exist' });
  assert.match(unreadable.next.action, /run "arcfactory requirements check"/);
  const fine = status(used(), approved);
  assert.doesNotMatch(fine.next.action, /requirements/);
});

test('slices show what they cover', () => {
  const m = status(used(), approved);
  assert.match(renderStatus(m).replace(/\s+/g, ' '), /Next ready: S1 Identity boundary \[covers FR-1\]/);
  assert.deepEqual(m.slices.next, { id: 'S1', title: 'Identity boundary', blockedBy: null, covers: ['FR-1'] });
});

test('a requirement text with control characters never reaches the line raw', () => {
  const hostile: RequirementsEvidence = { ...approved, approval: { ...approved.approval, approver: 'evil\u001b[31m\nFAKE' } };
  assert.doesNotMatch(renderStatus(status(used(), hostile)), /[\u001b]|\nFAKE/);
});
