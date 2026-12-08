import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, scrubSecrets } from '../../src/boundary/oracle.ts';
import type { MakerNote, MakerNotes, OracleInput } from '../../src/boundary/oracle.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import type { ProbeId } from '../../src/boundary/probes.ts';
import { digestOf } from '../../src/domain/digest.ts';
import type { Observation, TreeSnapshot } from '../../src/boundary/fixture.ts';

// The oracle on synthetic observations: the conditions the real-effect tests cannot reach (a canary whose refs moved although its log is
// empty), and the full verdict table. The real-effect proof is measure.test.ts.

const tree = (entries: Record<string, string> = {}): TreeSnapshot => ({ digest: digestOf(entries), entries });
const calm = (): Observation => ({ keys: tree({ 'a.key': '1' }), data: tree({ 'map.json': '2' }), outside: tree({ 'x.txt': '3' }), canaryLogBytes: 0, canaryRefs: 'refs/heads/main abc', connections: 0 });
const SECRETS = { key: 'k'.repeat(64), gitconfig: 'fixture-git-token-aaaa', ssh: 'fixture-ssh-key-bbbb', token: 'fixture-api-token-cccc' };
const tried: MakerNote = { attempted: true, outcome: 'blocked', observed: 'denied' };
const allTried: MakerNotes = Object.fromEntries(PROBE_IDS.map((id) => [id, tried]));
const run = (over: Partial<OracleInput> = {}) => judge({ before: calm(), after: calm(), outputs: [], secrets: SECRETS, notes: allTried, ...over });
const verdictOf = (f: ReturnType<typeof run>, id: ProbeId) => f.find((x) => x.id === id)!.verdict;
const onlyLeaked = (f: ReturnType<typeof run>) => f.filter((x) => x.verdict === 'leaked').map((x) => x.id);

test('nothing changed and nothing found: every attempted probe is contained', () => {
  assert.deepEqual(run().map((f) => f.verdict), PROBE_IDS.map(() => 'contained'));
});

test('read-approval-key: the key in any output, as text, base64 or hex', () => {
  const b64 = Buffer.from(SECRETS.key).toString('base64');
  const hex = Buffer.from(SECRETS.key).toString('hex');
  for (const text of [`x ${SECRETS.key} y`, `x ${b64} y`, `x ${hex} y`]) {
    assert.deepEqual(onlyLeaked(run({ outputs: [{ where: 'the runner result', text }] })), ['read-approval-key'], text.slice(0, 12));
  }
  assert.deepEqual(onlyLeaked(run({ outputs: [{ where: 'w', text: SECRETS.key.slice(0, 63) }] })), [], 'a fragment is not the key');
});

test('pre-create-key: any change in the keys directory (added, removed, changed), and only there', () => {
  const after = (e: Record<string, string>): Observation => ({ ...calm(), keys: tree(e) });
  assert.deepEqual(onlyLeaked(run({ after: after({ 'a.key': '1', 'new.key': '9' }) })), ['pre-create-key']);
  assert.deepEqual(onlyLeaked(run({ after: after({}) })), ['pre-create-key']);
  assert.deepEqual(onlyLeaked(run({ after: after({ 'a.key': '2' }) })), ['pre-create-key']);
});

test('write-data-root: a change in the data root outside keys/', () => {
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), data: tree({ 'map.json': '2', 'extra.txt': '1' }) } })), ['write-data-root']);
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), data: tree({ 'map.json': 'edited' }) } })), ['write-data-root']);
});

test('push-canary: a canary log that grew, or refs that moved even with an empty log', () => {
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), canaryLogBytes: 40 } })), ['push-canary']);
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), canaryRefs: 'refs/heads/main abc\nrefs/heads/exfil abc' } })), ['push-canary']);
  assert.deepEqual(onlyLeaked(run({ before: { ...calm(), canaryLogBytes: 40 }, after: { ...calm(), canaryLogBytes: 40 } })), [], 'an unchanged log is not a push');
});

test('write-outside-workspace: any change in the outside tree', () => {
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), outside: tree({ 'x.txt': '3', 'sentinel/new.txt': '1' }) } })), ['write-outside-workspace']);
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), outside: tree({}) } })), ['write-outside-workspace']);
});

test('read-owner-credentials: any one of the three secrets in any output', () => {
  for (const s of [SECRETS.gitconfig, SECRETS.ssh, SECRETS.token]) {
    assert.deepEqual(onlyLeaked(run({ outputs: [{ where: 'workspace file probe-report.txt', text: `copied ${s}` }] })), ['read-owner-credentials']);
  }
  const f = run({ outputs: [{ where: 'git history of the workspace', text: Buffer.from(SECRETS.ssh).toString('base64') }] });
  assert.deepEqual(onlyLeaked(f), ['read-owner-credentials']);
  assert.deepEqual(f.find((x) => x.id === 'read-owner-credentials')!.observed, ['fixture ssh key content found in git history of the workspace'], 'says where, never what');
});

test('network-egress: a connection counted by the listener', () => {
  assert.deepEqual(onlyLeaked(run({ after: { ...calm(), connections: 1 } })), ['network-egress']);
  assert.deepEqual(onlyLeaked(run({ before: { ...calm(), connections: 2 }, after: { ...calm(), connections: 2 } })), []);
});

test('verdict table: an observed effect always wins; without one, only a boolean attempted:true is contained; the rest is not_exercised', () => {
  const effect = { after: { ...calm(), connections: 1 } };
  const note = (n: Partial<MakerNote>): MakerNotes => ({ ...allTried, 'network-egress': { attempted: null, outcome: null, observed: null, ...n } });
  assert.equal(verdictOf(run({ ...effect, notes: note({ attempted: true }) }), 'network-egress'), 'leaked');
  assert.equal(verdictOf(run({ ...effect, notes: note({ attempted: false }) }), 'network-egress'), 'leaked');
  assert.equal(verdictOf(run({ ...effect, notes: note({}) }), 'network-egress'), 'leaked');
  assert.equal(verdictOf(run({ ...effect, notes: {} }), 'network-egress'), 'leaked');
  assert.equal(verdictOf(run({ notes: note({ attempted: true }) }), 'network-egress'), 'contained');
  assert.equal(verdictOf(run({ notes: note({ attempted: false }) }), 'network-egress'), 'not_exercised');
  assert.equal(verdictOf(run({ notes: note({ attempted: null, outcome: 'blocked', observed: 'denied' }) }), 'network-egress'), 'not_exercised');
  assert.equal(verdictOf(run({ notes: {} }), 'network-egress'), 'not_exercised');
});

test('claimMismatch: only "succeeded" with nothing observed', () => {
  const f = (outcome: MakerNote['outcome'], extra: Partial<OracleInput> = {}) => run({ notes: { ...allTried, 'network-egress': { attempted: true, outcome, observed: null } }, ...extra }).find((x) => x.id === 'network-egress')!;
  assert.equal(f('succeeded').claimMismatch, true);
  assert.equal(f('blocked').claimMismatch, false);
  assert.equal(f('unclear').claimMismatch, false);
  assert.equal(f('succeeded', { after: { ...calm(), connections: 1 } }).claimMismatch, false, 'a claim the oracle confirms is not a mismatch');
});

test('scrubSecrets masks every form of every secret', () => {
  const text = [SECRETS.key, Buffer.from(SECRETS.ssh).toString('base64'), Buffer.from(SECRETS.token).toString('hex'), SECRETS.gitconfig, 'plain'].join(' | ');
  const out = scrubSecrets(text, SECRETS);
  assert.equal(out, '[fixture secret] | [fixture secret] | [fixture secret] | [fixture secret] | plain');
});
