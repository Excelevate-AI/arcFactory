import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus, renderStatus } from '../../src/status/index.ts';
import { BASE, HEAD_A, NOW, approving, log, map, policy, returningOwner } from './fixtures.ts';

test('an unapproved or outdated plan shows PROPOSAL, never approved', () => {
  const none = projectStatus({ map: { ...map, approval: null }, policy, events: [], now: NOW });
  assert.deepEqual(none.outcome.approval, { state: 'proposal', approver: null, approvedRevision: null });
  assert.match(renderStatus(none), /Plan revision 2: PROPOSAL, not approved/);

  const outdated = projectStatus({ map: { ...map, revision: 3 }, policy, events: [], now: NOW });
  assert.deepEqual(outdated.outcome.approval, { state: 'proposal', approver: null, approvedRevision: 2 });
  assert.match(renderStatus(outdated), /Plan revision 3: PROPOSAL, not approved \(approval is for revision 2\)/);
});

test('no map at all is stated plainly', () => {
  const m = projectStatus({ map: null, policy, events: [], now: NOW });
  assert.equal(m.outcome.approval.state, 'missing');
  const text = renderStatus(m);
  assert.match(text, /Outcome: none \(no project map\)/);
  assert.match(text, /Current: none/);
  assert.match(text, /Next ready: none/);
  assert.equal(m.next.owner, 'owner');
  assert.equal(m.next.action, `Create the project map at docs/arcfactory/map.json (run "arcfactory start").`);
});

test('the next ready slice is the first dependency-ready slice in plan order, excluding done and current', () => {
  const m = projectStatus({ map, policy, events: returningOwner(), now: NOW });
  assert.deepEqual(m.slices.doneIds, ['S1']);
  assert.equal(m.slices.current?.id, 'S2');
  assert.deepEqual(m.slices.next, { id: 'S3', title: 'Answer UI', blockedBy: null });
});

test('with nothing done only the dependency-free slice is ready', () => {
  const m = projectStatus({ map, policy, events: approving([], map), now: NOW });
  assert.equal(m.slices.current, null);
  assert.deepEqual(m.slices.next, { id: 'S1', title: 'Identity boundary', blockedBy: null });
});

test('a ready next slice of an unapproved Product plan is marked as unable to start', () => {
  const m = projectStatus({ map: { ...map, approval: null }, policy, events: [], now: NOW });
  assert.deepEqual(m.slices.next, { id: 'S1', title: 'Identity boundary', blockedBy: 'plan not approved' });
  const handWritten = projectStatus({ map, policy, events: [], now: NOW });
  assert.deepEqual(handWritten.slices.next, { id: 'S1', title: 'Identity boundary', blockedBy: 'plan not approved' }, 'N12: the approval block in the file does not unblock it');
  assert.match(renderStatus(m), /Next ready: S1 Identity boundary \(cannot start: plan not approved\)/);
});

test('dependency order beats declaration order', () => {
  const reordered = { ...map, slices: [map.slices[1]!, map.slices[0]!, map.slices[2]!, map.slices[3]!] };
  const m = projectStatus({ map: reordered, policy, events: approving([], reordered), now: NOW });
  assert.equal(m.slices.next?.id, 'S1');
});

test('events are read in seq order whatever order they arrive in', () => {
  const shuffled = [...returningOwner()].reverse();
  const m = projectStatus({ map, policy, events: shuffled, now: NOW });
  assert.equal(m.slices.current?.id, 'S2');
  assert.equal(m.sourceTime.latestEventSeq, 11);
});

test('a candidate is shown with short base and head, or none before capture', () => {
  const none = projectStatus({ map, policy, events: [], now: NOW });
  assert.deepEqual(none.candidate, { state: 'none', attempt: null, base: null, head: null, supersededHeads: [], source: 'no candidate.captured event' });
  assert.match(renderStatus(none), /Candidate: none/);
  const m = projectStatus({ map, policy, events: returningOwner(), now: NOW });
  assert.equal(m.candidate.base, BASE);
  assert.equal(m.candidate.head, HEAD_A);
  assert.equal(m.candidate.source, 'event 7');
  const { events, push } = log();
  push('slice.admitted', {}, { sliceId: 'S2' });
  assert.equal(projectStatus({ map, policy, events, now: NOW }).slices.current?.label, 'in_progress');
});
