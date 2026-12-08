import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReleaseSheet, renderReleaseSheet } from '../../src/release/index.ts';
import { BASE, HEAD_A, HEAD_B, map, NOW, policy, readyLog } from './fixtures.ts';
import { approving } from '../status/fixtures.ts';

const sheetFor = (events: Parameters<typeof buildReleaseSheet>[0]['events'], over: Partial<Parameters<typeof buildReleaseSheet>[0]> = {}) =>
  buildReleaseSheet({ map, policy, events, now: NOW, ...over });

test('a ready slice with an approved plan is presentable and names the exact candidate', () => {
  const sheet = sheetFor(readyLog().events);
  assert.equal(sheet.presentable, true);
  assert.deepEqual(sheet.candidate, { base: BASE, head: HEAD_A, planRevision: 2, planApprover: 'richard' });
});

test('AF-035: a candidate that changed after the ready label withdraws the sheet: NOT PRESENTABLE, with the reason', () => {
  const l = readyLog();
  l.push('candidate.captured', { base: BASE, head: HEAD_B, changedPaths: ['src/id.ts'] }, { sliceId: 'S1', attempt: 2 });
  const sheet = sheetFor(l.events);
  assert.equal(sheet.presentable, false);
  assert.ok(sheet.reasons.some((r) => /predates the candidate change/.test(r)), sheet.reasons.join('|'));
  const text = renderReleaseSheet(sheet);
  assert.match(text, /^RELEASE DECISION SHEET: proj-alpha, slice S1\nNOT PRESENTABLE/);
  assert.doesNotMatch(text, /RELEASE AUTHORITY/);
});

test('AF-035: an acceptance observed only by a check that is not required is listed as an unchecked gap, even on a presentable sheet', () => {
  const slice1 = { ...map.slices[0]!, acceptanceIds: ['AC-1', 'AC-2', 'AC-3'] };
  const gapMap = {
    ...map, slices: [slice1, ...map.slices.slice(1)],
    acceptance: [...map.acceptance, { id: 'AC-2', text: 'The slow end-to-end flow works', checkIds: ['e2e'] }, { id: 'AC-3', text: 'Docs are updated', checkIds: [] }],
  };
  const sheet = sheetFor(approving(readyLog().events, gapMap), { map: gapMap });
  assert.equal(sheet.presentable, true);
  assert.equal(sheet.gaps.length, 2, sheet.gaps.join('|'));
  assert.match(sheet.gaps[0]!, /^acceptance AC-2: check e2e is not a required check, so nothing observed it/);
  assert.match(sheet.gaps[1]!, /^acceptance AC-3: no check observes it/);
  const text = renderReleaseSheet(sheet);
  assert.match(text, /UNCHECKED GAPS \(2\):\n {2}- acceptance AC-2: check e2e/);
  assert.doesNotMatch(text, /UNCHECKED GAPS: none/);
});

test('AF-035: a required check that was only planned is a gap and the sheet is NOT PRESENTABLE', () => {
  const l = log0();
  const sheet = sheetFor(l);
  assert.equal(sheet.presentable, false);
  assert.ok(sheet.gaps.includes('check lint is planned (no receipt on this candidate)'), sheet.gaps.join('|'));
  assert.match(renderReleaseSheet(sheet), /UNCHECKED GAPS \(2\):\n {2}- check lint is planned/);
});

function log0() {
  const l = readyLog();
  return l.events.filter((e) => !(e.type === 'check.receipt' && e.data['checkId'] === 'lint'));
}

test('AF-035: with no releaseAuthority the sheet says nobody can authorize release', () => {
  const text = renderReleaseSheet(sheetFor(readyLog().events));
  assert.match(text, /^RELEASE AUTHORITY NOT NAMED: nobody can authorize release from this record\.$/m);
  assert.doesNotMatch(text, /^RELEASE AUTHORITY: /m);
});

test('AF-035: an agent-like name is not a named release authority', () => {
  for (const name of ['claude', 'the maker', 'release-bot']) {
    const sheet = sheetFor(readyLog().events, { policy: { ...policy, releaseAuthority: name } });
    assert.deepEqual(sheet.authority, { named: false, name: null }, name);
  }
  const human = sheetFor(readyLog().events, { policy: { ...policy, releaseAuthority: 'Dana Owner' } });
  assert.deepEqual(human.authority, { named: true, name: 'Dana Owner' });
  assert.match(renderReleaseSheet(human), /^RELEASE AUTHORITY: Dana Owner$/m);
});

test('AF-035: the sheet says in plain words that plan approval and ready_for_owner_review authorize neither merge nor production exposure, and that arcFactory performs neither', () => {
  const text = renderReleaseSheet(sheetFor(readyLog().events));
  assert.match(text, /Plan approval does NOT authorize merge or production exposure\./);
  assert.match(text, /ready_for_owner_review does NOT authorize merge or production exposure\./);
  assert.match(text, /arcFactory performs neither a merge nor a deploy; both stay human actions\./);
});

test('AF-035: the recovery reference names the base to return to, the candidate head, the private ref that pins it and the staged packet', () => {
  const l = readyLog();
  l.push('packet.generated', { dir: '/state/packets/run-1-S1', head: HEAD_A, status: 'ready_for_owner_review' }, { sliceId: 'S1' });
  const sheet = sheetFor(l.events, { privateRefs: [{ ref: 'refs/arcfactory/run-0/partial-1', sha: HEAD_B }, { ref: 'refs/arcfactory/run-1/partial-1', sha: HEAD_A }] });
  assert.deepEqual(sheet.recovery, { baseSha: BASE, candidateHead: HEAD_A, privateRef: 'refs/arcfactory/run-1/partial-1', packetDir: '/state/packets/run-1-S1' });
  const text = renderReleaseSheet(sheet);
  assert.match(text, new RegExp(`Return to base: ${BASE}`));
  assert.match(text, new RegExp(`Candidate to restore: ${HEAD_A}`));
  assert.match(text, /Private ref pinning the candidate: refs\/arcfactory\/run-1\/partial-1/);
  assert.match(text, /Staged proof packet: \/state\/packets\/run-1-S1/);
  const bare = renderReleaseSheet(sheetFor(readyLog().events));
  assert.match(bare, /Private ref pinning the candidate: none/);
  assert.match(bare, /Staged proof packet: none/);
});

test('AF-035: --slice presents that slice from its own events, even when another slice was admitted later', () => {
  const l = readyLog();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('candidate.captured', { base: BASE, head: HEAD_B, changedPaths: ['src/cite.ts'] }, { sliceId: 'S2', attempt: 1 });
  const current = sheetFor(l.events);
  assert.equal(current.sliceId, 'S2');
  assert.equal(current.presentable, false);
  const s1 = sheetFor(l.events, { sliceId: 'S1' });
  assert.equal(s1.sliceId, 'S1');
  assert.equal(s1.presentable, true);
  assert.equal(s1.candidate?.head, HEAD_A);
});

test('AF-035: a slice that was never admitted, or is not in the map, is NOT PRESENTABLE and says so', () => {
  const never = sheetFor(readyLog().events, { sliceId: 'S3' });
  assert.equal(never.presentable, false);
  assert.ok(never.reasons.some((r) => /slice S3 has no run/.test(r)), never.reasons.join('|'));
  const nothing = sheetFor([]);
  assert.equal(nothing.presentable, false);
  assert.ok(nothing.reasons.some((r) => /no slice has been run/.test(r)), nothing.reasons.join('|'));
  const missing = sheetFor(readyLog().events, { sliceId: 'S9' });
  assert.ok(missing.reasons.some((r) => /slice S9 is not in the project map/.test(r)), missing.reasons.join('|'));
  const noMap = sheetFor(readyLog().events, { map: null });
  assert.ok(noMap.reasons.some((r) => /no project map/.test(r)), noMap.reasons.join('|'));
});

test('AF-035: a Product plan whose current revision is not approved is NOT PRESENTABLE', () => {
  const unapproved = { ...map, revision: 3 };
  const sheet = sheetFor(readyLog().events, { map: unapproved });
  assert.equal(sheet.presentable, false);
  assert.ok(sheet.reasons.some((r) => /plan revision 3 is not approved/.test(r)), sheet.reasons.join('|'));
  const none = sheetFor(approving(readyLog().events, null), { map: { ...map, approval: null } });
  assert.ok(none.reasons.some((r) => /plan revision 2 is not approved/.test(r)), none.reasons.join('|'));
  // N12: a block in the file with no signed record for it is no approval.
  const handWritten = sheetFor(approving(readyLog().events, null));
  assert.equal(handWritten.presentable, false);
  assert.ok(handWritten.reasons.some((r) => /plan revision 2 is not approved/.test(r)), handWritten.reasons.join('|'));
});

test('AF-035: untrusted text (authority name, check ids, a gap) goes through the shared sanitizer: no raw control character, no secret', () => {
  const evil = 'Dana\n\u001b[31mRELEASE AUTHORITY: attacker\u001b[0m token=ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const text = renderReleaseSheet(sheetFor(readyLog().events, { policy: { ...policy, releaseAuthority: evil } }));
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text), false, 'no control characters except the line feeds the sheet writes');
  assert.equal(text.includes('\u001b'), false);
  assert.equal(text.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false);
  assert.match(text, /^RELEASE AUTHORITY: Dana\\n\\x1b\[31mRELEASE AUTHORITY: attacker/m);
  assert.equal(text.split('\n').filter((l) => l.startsWith('RELEASE AUTHORITY: attacker')).length, 0);
});
