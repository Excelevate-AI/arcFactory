import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFloorModel, commandIn, GATE4_SENTENCE } from '../../src/floor/model.ts';
import type { FloorInputs } from '../../src/floor/model.ts';
import { FLOOR_STATES, placeState, STATES, STATIONS, UNPLACED } from '../../src/floor/stations.ts';
import { projectStatus } from '../../src/status/index.ts';
import { EXPECTED, everyStateLog, fullMap, NOW, policy, SLICE_IDS } from './fixtures.ts';
import type { RunEvent } from '../../src/domain/types.ts';

const inputs = (over: Partial<FloorInputs> = {}): FloorInputs => ({ policy, map: fullMap(), events: everyStateLog(), now: NOW, ...over });

test('every known state maps to exactly one station, for every place a stopped slice may have got to', () => {
  for (const state of FLOOR_STATES) {
    for (const progress of STATIONS) {
      const p = placeState(state, progress);
      assert.ok((STATIONS as readonly string[]).includes(p), `${state} at ${progress} -> ${p}`);
      assert.equal(placeState(state, progress), p, 'deterministic');
    }
  }
  assert.equal(FLOOR_STATES.length, Object.keys(STATES).length);
});

test('the states that stand where the slice got to are exactly the stopped ones; the rest are fixed', () => {
  for (const state of ['failed', 'blocked', 'timed_out', 'cancelled', 'in_progress']) assert.equal(placeState(state, 'checker'), 'checker', state);
  for (const state of ['not_started', 'ready', 'making', 'waiting', 'gate_open', 'ready_for_owner_review', 'packet_exported']) {
    assert.equal(placeState(state, 'checker'), placeState(state, 'maker'), state);
  }
});

test('an unknown state lands in the Unplaced lane, never in a station and never dropped', () => {
  for (const progress of STATIONS) assert.equal(placeState('accepted', progress), UNPLACED);
  assert.equal(placeState('', 'maker'), UNPLACED);
  assert.equal(placeState('constructor', 'maker'), UNPLACED, 'inherited object keys are not states');
});

test('a hand-built log puts every slice in the state and station it should', () => {
  const m = buildFloorModel(inputs());
  assert.equal(m.slices.length, SLICE_IDS.length);
  for (const id of SLICE_IDS) {
    const s = m.slices.find((x) => x.id === id)!;
    assert.deepEqual({ state: s.state, station: s.station }, EXPECTED[id], `${id}: ${s.state} at ${s.station}`);
  }
  assert.deepEqual(m.unplaced, []);
  assert.equal(Object.values(m.lanes).flat().length, SLICE_IDS.length, 'each slice is in exactly one lane');
  for (const st of STATIONS) assert.ok(m.lanes[st], `lane ${st}`);
});

test('a slice whose label this version does not know goes to Unplaced with the reason, and is still listed', () => {
  const events = everyStateLog();
  events.push({ seq: events.length + 1, ts: '2026-12-06T10:00:00.000Z', type: 'slice.label', runId: 'run-S2', sliceId: 'S2', data: { label: 'accepted' } });
  const m = buildFloorModel(inputs({ events }));
  const s2 = m.slices.find((s) => s.id === 'S2')!;
  assert.equal(s2.station, UNPLACED);
  assert.match(s2.unplacedReason!, /"accepted".*not know/);
  assert.deepEqual(m.unplaced.map((u) => u.id), ['S2']);
  assert.equal(m.lanes[UNPLACED]!.includes('S2'), true);
  assert.equal(m.slices.length, SLICE_IDS.length);
});

test('a slice the log names but the map does not is Unplaced with that reason', () => {
  const events = everyStateLog();
  const n = events.length;
  events.push({ seq: n + 1, ts: '2026-12-06T10:00:00.000Z', type: 'slice.admitted', runId: 'run-X', sliceId: 'S99', data: {} });
  const m = buildFloorModel(inputs({ events }));
  const ghost = m.slices.find((s) => s.id === 'S99')!;
  assert.equal(ghost.station, UNPLACED);
  assert.match(ghost.unplacedReason!, /project map does not list it/);
  assert.deepEqual(ghost.stateCite.seqs, [n + 1]);
});

test('with no project map nothing is invented: the log-only slices are Unplaced', () => {
  const m = buildFloorModel(inputs({ map: null }));
  assert.equal(m.slices.every((s) => s.station === UNPLACED), true);
  assert.match(m.next.sentence, /project map/i);
});

test('the one next action is the status model\'s, sentence and exact command', () => {
  const i = inputs();
  const status = projectStatus({ map: i.map, policy: i.policy, events: i.events, now: i.now });
  const m = buildFloorModel(i);
  assert.equal(m.next.idle, false);
  assert.equal(m.next.sentence, status.next.action);
  assert.equal(m.next.owner, status.next.owner);
  // The status model words a waiting approval as "Answer ..." with no command; the floor adds the `approve` command for that same event.
  assert.equal(commandIn(status.next.action), null);
  assert.equal(m.next.command, 'arcfactory approve gate-1 --as <Name>');
});

test('when the status model quotes a command, the floor shows exactly that command', () => {
  const i = inputs({ events: [] });
  const status = projectStatus({ map: i.map, policy: i.policy, events: [], now: i.now });
  assert.equal(buildFloorModel(i).next.command, commandIn(status.next.action));
  assert.equal(buildFloorModel(i).next.command, 'arcfactory run S1');
});

test('commandIn takes the quoted arcfactory command and nothing else', () => {
  assert.equal(commandIn('Start slice S1 with "arcfactory run S1".'), 'arcfactory run S1');
  assert.equal(commandIn('Run "arcfactory resume" to re-run checks on the current candidate.'), 'arcfactory resume');
  assert.equal(commandIn('Review plan revision 2 and approve it with "arcfactory plan approve --as <Name>" (x); no maker runs.'), 'arcfactory plan approve --as <Name>');
  assert.equal(commandIn('Answer "Which header?"'), null);
  assert.equal(commandIn('Review candidate abc1234 and decide whether to accept it; arcFactory never merges or deploys.'), null);
});

test('a first run: the next action starts the first ready slice', () => {
  const m = buildFloorModel({ policy, map: { ...fullMap(), slices: fullMap().slices.slice(0, 2) }, events: [], now: NOW });
  assert.equal(m.next.command, 'arcfactory run S1');
  assert.equal(m.events.count, 0);
  assert.equal(m.slices[0]!.station, 'ready');
  assert.equal(m.slices[1]!.station, 'map');
  assert.match(m.slices[1]!.waitingOn.text, /S1/);
});

test('when every slice is ready for owner review, nothing needs the owner and the page says so', () => {
  const events = everyStateLog().filter((e) => e.sliceId === 'S2' || e.sliceId === undefined);
  const map = { ...fullMap(), slices: fullMap().slices.filter((s) => s.id === 'S2') };
  const m = buildFloorModel({ policy, map, events, now: NOW });
  assert.equal(m.next.idle, true);
  assert.match(m.next.sentence, /^Nothing needs you right now/);
  assert.equal(m.next.command, null);
});

test('a run that holds the writer lock is "running", not a request for the owner', () => {
  const events = everyStateLog().filter((e) => e.sliceId === 'S10' || e.sliceId === undefined);
  const map = { ...fullMap(), slices: fullMap().slices.filter((s) => s.id === 'S10') };
  const live = buildFloorModel({ policy, map, events, now: NOW, runActive: true });
  assert.equal(live.next.idle, true);
  assert.match(live.next.sentence, /run is in progress on slice S10/);
  const dead = buildFloorModel({ policy, map, events, now: NOW, runActive: false });
  assert.equal(dead.next.idle, false);
  assert.equal(dead.next.command, 'arcfactory resume');
  assert.equal(dead.slices[0]!.waitingOn.command, 'arcfactory resume');
});

test('the Gate 4 and alpha sentences are in the banner for every input, including none at all', () => {
  const variants: FloorInputs[] = [
    inputs(), { policy, map: null, events: [], now: NOW }, inputs({ boundary: { verified: false, reason: 'none', detail: 'x' } }),
    inputs({ simulated: true }),
  ];
  for (const v of variants) {
    const m = buildFloorModel(v);
    assert.match(m.banner.gate4, /Gate 4 \(boundary\) is not met/);
    assert.match(m.banner.alpha, /own repositories only/);
    assert.equal(m.banner.gate4, GATE4_SENTENCE);
  }
});

test('the boundary banner says verified or NOT VERIFIED with the reason, and labels a simulated measurement', () => {
  const none = buildFloorModel(inputs());
  assert.equal(none.banner.boundary.verified, false);
  assert.equal(none.banner.boundary.headline, 'Boundary NOT VERIFIED');
  assert.match(none.banner.boundary.reason!, /no boundary evidence was supplied/i);
  const expired = buildFloorModel(inputs({ boundary: { verified: false, reason: 'expired', detail: 'x' } }));
  assert.match(expired.banner.boundary.reason!, /expired/i);
  const ok = buildFloorModel(inputs({ boundary: { verified: true, receiptId: 'br-abc', seq: 5, runnerDigest: 'd'.repeat(64), checkedAt: NOW, validUntil: NOW, simulated: true } }));
  assert.equal(ok.banner.boundary.headline, 'Boundary verified for this runner');
  assert.match(ok.banner.boundary.detail, /SIMULATED/);
  assert.deepEqual(ok.banner.boundary.cite.seqs, [5]);
});

test('the simulated label is carried when the inputs say the data are a fixture', () => {
  assert.equal(buildFloorModel(inputs()).simulated.on, false);
  const m = buildFloorModel(inputs({ simulated: true }));
  assert.equal(m.simulated.on, true);
  assert.match(m.simulated.text, /^SIMULATED DEMO DATA:/);
});

test('approval key states are stated, not guessed', () => {
  assert.equal(buildFloorModel(inputs()).banner.key.state, 'unchecked');
  assert.equal(buildFloorModel(inputs({ approvalKey: { state: 'none' } })).banner.key.state, 'none');
  const bad = buildFloorModel(inputs({ approvalKey: { state: 'unrecorded', fingerprint: 'a'.repeat(16), reason: 'the approval key was not created by arcfactory init' } }));
  assert.match(bad.banner.key.headline, /NOT trusted/);
  assert.equal(buildFloorModel(inputs({ approvalKey: { state: 'unreadable', reason: 'permission denied' } })).banner.key.state, 'unreadable');
});

test('every claim carries an event number, or says it comes from the map or from an absence', () => {
  const m = buildFloorModel(inputs());
  const bySeq = new Set(everyStateLog().map((e) => e.seq));
  const check = (what: string, c: { seqs: number[]; basis?: string }) => {
    assert.ok(c.seqs.length > 0 || c.basis !== undefined, `${what} cites nothing`);
    for (const s of c.seqs) assert.ok(bySeq.has(s), `${what} cites event ${s}, which is not in the log`);
  };
  for (const s of m.slices) {
    check(`${s.id} state`, s.stateCite);
    check(`${s.id} waiting`, s.waitingOn.cite);
    check(`${s.id} candidate`, s.candidate.cite);
    check(`${s.id} checker`, s.checker.cite);
    for (const c of s.checks) check(`${s.id} check ${c.id}`, c.cite);
    if (s.packet) check(`${s.id} packet`, s.packet.cite);
    for (const a of s.attempts) check(`${s.id} attempt ${a.n}`, a.cite);
    if (!['not_started', 'ready'].includes(s.state)) assert.ok(s.stateCite.seqs.length > 0, `${s.id} (${s.state}): a slice with a run states its state from the log`);
  }
  check('next action', m.next.cite);
  check('boundary', m.banner.boundary.cite);
  check('plan', m.banner.plan.cite);
  check('key', m.banner.key.cite);
});

test('the Log lists exactly the events something on the page cites, in order, with type and time', () => {
  const m = buildFloorModel(inputs());
  const cited = new Set<number>([...m.slices.flatMap((s) => s.cites), ...m.next.cite.seqs]);
  for (const l of m.log) assert.ok(typeof l.type === 'string' && Number.isFinite(Date.parse(l.ts)));
  assert.deepEqual(m.log.map((l) => l.seq), [...m.log.map((l) => l.seq)].sort((a, b) => a - b));
  for (const s of cited) assert.ok(m.log.some((l) => l.seq === s), `event ${s} cited but not in the Log`);
  assert.ok(m.log.length < everyStateLog().length + 1);
});

test('the model is deterministic: the same inputs give the same model, whatever order the events arrive in', () => {
  const a = buildFloorModel(inputs());
  const b = buildFloorModel(inputs({ events: [...everyStateLog()].reverse() }));
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(buildFloorModel(inputs())));
});

test('event count, last event and a digest of the log are stated; any change to the log changes the digest', () => {
  const m = buildFloorModel(inputs());
  assert.equal(m.events.count, everyStateLog().length);
  assert.match(m.events.digest, /^[0-9a-f]{64}$/);
  const events = everyStateLog();
  (events[3] as RunEvent).data = { ...events[3]!.data, tampered: true };
  assert.notEqual(buildFloorModel(inputs({ events })).events.digest, m.events.digest);
});

test('check chips carry the receipt id and the event number; a never-run slice shows planned checks with no event', () => {
  const m = buildFloorModel(inputs());
  const s1 = m.slices.find((s) => s.id === 'S1')!;
  assert.deepEqual(s1.checks.map((c) => [c.id, c.state]), [['unit', 'pass'], ['lint', 'pass']]);
  assert.ok(s1.checks.every((c) => c.receiptId !== null && c.cite.seqs.length === 1));
  const s5 = m.slices.find((s) => s.id === 'S5')!;
  assert.deepEqual(s5.checks.map((c) => [c.id, c.state]), [['unit', 'pass'], ['lint', 'fail']]);
  const s15 = m.slices.find((s) => s.id === 'S15')!;
  assert.deepEqual(s15.checks.map((c) => c.state), ['planned', 'planned']);
  assert.ok(s15.checks.every((c) => c.cite.basis === 'absence'));
});

test('checker findings are counted by severity and the text is capped and single-line', () => {
  const events = everyStateLog();
  const seq = events.length + 1;
  events.push({ seq, ts: '2026-12-06T10:00:00.000Z', type: 'checker.result', runId: 'run-S12', sliceId: 'S12', attempt: 1,
    data: { verdict: 'fail', candidateHead: `${(12).toString(16).padStart(7, '0')}${'a'.repeat(33)}`, findings: [
      { id: 'F-1', severity: 'blocker', summary: `leak\nsecond line ${'x'.repeat(600)}` }, { id: 'F-2', severity: 'minor', summary: 'typo' }, { id: 'F-3', severity: 'bogus', summary: 'ignored' },
    ] } });
  const s = buildFloorModel(inputs({ events })).slices.find((x) => x.id === 'S12')!;
  assert.deepEqual(s.checker.counts, { blocker: 1, major: 0, minor: 1 });
  assert.equal(s.checker.findings.length, 2);
  assert.ok(s.checker.findings[0]!.summary.length <= 280);
  assert.equal(s.checker.findings[0]!.summary.includes('\n'), false);
});

test('the waiting-on line names the exact command, and never offers one for merge or deploy', () => {
  const m = buildFloorModel(inputs());
  assert.equal(m.slices.find((s) => s.id === 'S15')!.waitingOn.command, 'arcfactory run S15');
  assert.equal(m.slices.find((s) => s.id === 'S3')!.waitingOn.command, 'arcfactory approve gate-1 --as <Name>');
  assert.equal(m.slices.find((s) => s.id === 'S4')!.waitingOn.command, null, 'a decision is answered in the map or recipe, not by a command');
  assert.equal(m.slices.find((s) => s.id === 'S2')!.waitingOn.command, 'arcfactory release --slice S2');
  assert.equal(m.slices.find((s) => s.id === 'S8')!.waitingOn.command, 'arcfactory boundary-check --yes-risk');
  const events = everyStateLog();
  events.push({ seq: events.length + 1, ts: '2026-12-06T10:00:00.000Z', type: 'approval.waiting', runId: 'run-S2', sliceId: 'S2', data: { id: 'm-1', action: 'merge', target: 'main' } });
  const s2 = buildFloorModel(inputs({ events })).slices.find((s) => s.id === 'S2')!;
  assert.equal(s2.waitingOn.command, null);
});

test('risk and guard info: a slice under src/auth/ shows its security_review gate before anyone runs it', () => {
  const m = buildFloorModel(inputs());
  assert.deepEqual(m.slices.find((s) => s.id === 'S3')!.risk.gates, ['security_review']);
  assert.deepEqual(m.slices.find((s) => s.id === 'S15')!.risk.gates, []);
});

test('attempts and caps: attempt n of max from the run log', () => {
  const m = buildFloorModel(inputs());
  assert.deepEqual(m.slices.find((s) => s.id === 'S13')!.attempt, { n: 2, max: 3 });
  assert.deepEqual(m.slices.find((s) => s.id === 'S15')!.attempt, { n: 0, max: 3 });
  const s6 = m.slices.find((s) => s.id === 'S6')!;
  assert.equal(s6.attempts[0]!.repair?.findings, 1);
});

test('a Product plan that is not approved keeps unstarted slices on the Map with the approve command', () => {
  const map = { ...fullMap(), size: 'product' as const };
  const m = buildFloorModel({ policy, map, events: [], now: NOW });
  assert.equal(m.slices[0]!.station, 'map');
  assert.equal(m.slices[0]!.waitingOn.command, 'arcfactory plan approve --as <Name>');
  assert.equal(m.banner.plan.state, 'proposal');
});

test('project text is cleaned: control characters, bidi marks and secrets never reach the model', () => {
  const map = fullMap();
  map.slices[0]!.title = 'Evil‮ title\nsk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
  const m = buildFloorModel(inputs({ map }));
  const t = m.slices[0]!.title;
  assert.equal(/[‮\n]/.test(t), false);
  assert.equal(t.includes('abcdefghijklmnopqrstuvwxyz0123456789'), false);
});

test('an export approval left open in the log is moot once the packet was exported after it; any other open approval, or one asked after the export, still shows', () => {
  const base = everyStateLog();
  const exportedAt = base.findIndex((e) => e.type === 'packet.exported' && e.sliceId === 'S1');
  const waiting = (data: Record<string, unknown>): RunEvent => ({ seq: 0, ts: NOW, type: 'approval.waiting', runId: 'run-S1', sliceId: 'S1', data });
  /** The waiting event goes in just before (or, with `after`, just after) the export; seqs are renumbered in order. */
  const withWaiting = (data: Record<string, unknown>, after = false): RunEvent[] => {
    const list = [...base.slice(0, exportedAt + (after ? 1 : 0)), waiting(data), ...base.slice(exportedAt + (after ? 1 : 0))];
    return list.map((e, i) => ({ ...e, seq: i + 1 }));
  };
  const exportAsk = { id: 'child-decision-1', action: 'export_packet', target: '/repo/docs/arcfactory/proof', owner: 'richard', candidateHead: 'x' };
  const s1 = (list: RunEvent[]) => buildFloorModel(inputs({ events: list })).slices.find((s) => s.id === 'S1')!;
  assert.equal(s1(withWaiting(exportAsk)).state, 'packet_exported');
  assert.equal(s1(withWaiting(exportAsk)).waitingOn.kind, 'none');
  const m = buildFloorModel(inputs({ events: withWaiting(exportAsk) }));
  assert.equal(/export_packet/.test(m.next.sentence), false, 'the page-level next action does not offer the settled export either');
  assert.equal(s1(withWaiting({ ...exportAsk, id: 'o', action: 'push_branch' })).waitingOn.kind, 'approval', 'only the export approval is moot');
  assert.equal(s1(withWaiting(exportAsk, true)).waitingOn.kind, 'approval', 'an export asked for after the export is a new ask');
});
