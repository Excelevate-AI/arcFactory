import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFloorModel } from '../../src/floor/model.ts';
import type { FloorInputs } from '../../src/floor/model.ts';
import { renderFloorPage } from '../../src/floor/render.ts';
import type { ProjectMap, RunEvent } from '../../src/domain/types.ts';
import type { RequirementsEvidence } from '../../src/requirements/evidence.ts';
import { requirementsDigest } from '../../src/requirements/schema.ts';
import { all, parseHtml, textOf } from '../floor/html.ts';
import { everyStateLog, fullMap, NOW, policy } from '../floor/fixtures.ts';

const PATH = 'docs/arcfactory/requirements.json';
const FILE = { schemaVersion: 1 as const, projectId: 'floor-demo', requirements: [
  { id: 'FR-1', kind: 'functional' as const, text: 'Citations are returned.' }, { id: 'FR-2', kind: 'functional' as const, text: 'Only permitted documents.' },
] };
const optedIn = (): ProjectMap => {
  const m = fullMap();
  return { ...m, requirements: { file: PATH }, slices: m.slices.map((s) => (s.id === 'S1' ? { ...s, covers: ['FR-1', 'FR-2'] } : s.id === 'S15' ? { ...s, covers: ['FR-2'] } : s)) };
};
/** The log plus one `requirements.approved` event, whose sequence number the evidence cites. */
const withApproval = (): { events: RunEvent[]; seq: number } => {
  const events = everyStateLog();
  const seq = events.length + 1;
  events.push({ seq, ts: '2026-12-06T09:59:00.000Z', type: 'requirements.approved', runId: 'requirements', data: { projectId: 'floor-demo', approver: 'richard', approvalId: 'rq-1', at: '2026-12-06T09:59:00.000Z', requirementsDigest: requirementsDigest(FILE) } });
  return { events, seq };
};
const approved = (seq: number): RequirementsEvidence => ({
  state: 'approved', path: PATH, digest: requirementsDigest(FILE), content: FILE, counts: { requirements: 2, covered: 2, proved: 2 },
  approval: { approver: 'richard', approvalId: 'rq-1', at: '2026-12-06T09:59:00.000Z', seq },
});
const build = (over: Partial<FloorInputs> = {}) => buildFloorModel({ policy, map: optedIn(), events: everyStateLog(), now: NOW, ...over });
const parse = (html: string) => { const p = parseHtml(html); assert.deepEqual(p.errors, [], 'the markup is well formed'); return p; };

test('floor, not used: the banner says so, no card has covers, and no chip list appears', () => {
  const m = buildFloorModel({ policy, map: fullMap(), events: everyStateLog(), now: NOW });
  assert.equal(m.banner.requirements.state, 'not_used');
  assert.match(m.banner.requirements.headline, /not used/i);
  assert.deepEqual(m.banner.requirements.cite, { seqs: [], basis: 'map' });
  assert.equal(m.slices.some((s) => 'covers' in s), false);
  const { root } = parse(renderFloorPage(m, { mode: 'static' }));
  assert.equal(all(root, 'ul').filter((u) => (u.attrs['aria-label'] ?? '').startsWith('Requirements covered')).length, 0);
  // and no map at all is "not used" too
  assert.equal(buildFloorModel({ policy, map: null, events: [], now: NOW }).banner.requirements.state, 'not_used');
});

test('floor, approved: the banner names the approver and short digest and cites the approval event; the log lists that event', () => {
  const { events, seq } = withApproval();
  const m = build({ events, requirements: approved(seq) });
  const r = m.banner.requirements;
  assert.equal(r.state, 'approved');
  assert.match(r.headline, /Requirements approved/);
  assert.match(r.detail, /richard/);
  assert.ok(r.detail.includes(requirementsDigest(FILE).slice(0, 12)));
  assert.deepEqual(r.cite.seqs, [seq]);
  assert.ok(m.log.some((l) => l.seq === seq && l.type === 'requirements.approved'), 'the cited event is in the log section');
  const html = renderFloorPage(m, { mode: 'static' });
  const { root } = parse(html);
  const banner = all(root, 'section').find((s) => s.attrs['id'] === 'banner')!;
  assert.match(textOf(banner), /Requirements approved/);
  assert.ok(html.includes(`href="#ev-${seq}"`));
  assert.ok(all(root).some((e) => e.attrs['id'] === `ev-${seq}`), 'and the link has a target');
});

test('floor, used but not approved / stale / not checked: each is stated, with no event invented', () => {
  const states: Array<[RequirementsEvidence | undefined, string, RegExp]> = [
    [{ state: 'not_approved', path: PATH, digest: 'a'.repeat(64) }, 'not_approved', /not approved/i],
    [{ state: 'stale', path: PATH, digest: 'a'.repeat(64), approvedDigest: 'b'.repeat(64), approvalId: 'rq-1' }, 'stale', /stale|changed since/i],
    [{ state: 'forged', path: PATH, digest: 'a'.repeat(64), detail: 'event 3 requirements.approved (bad_signature) was ignored', keyProblem: null }, 'forged', /did not verify|ignored/i],
    [{ state: 'problems', path: PATH, digest: 'a'.repeat(64), problems: [{ code: 'uncovered', message: 'FR-2 is covered by no slice', repair: 'x' }] }, 'problems', /problem/i],
    [{ state: 'unreadable', path: PATH, kind: 'missing', detail: 'missing' }, 'unreadable', /cannot be read|unreadable|missing/i],
    [undefined, 'not_checked', /not checked/i],
  ];
  for (const [evidence, state, re] of states) {
    const m = build(evidence ? { requirements: evidence } : {});
    assert.equal(m.banner.requirements.state, state);
    assert.match(`${m.banner.requirements.headline} ${m.banner.requirements.detail}`, re, state);
    assert.deepEqual(m.banner.requirements.cite.seqs, [], `${state}: nothing to cite`);
    assert.ok(m.banner.requirements.cite.basis, `${state}: says why`);
  }
});

test('floor, stale: cites the older approval event it was bound to, when the log has one', () => {
  const { events, seq } = withApproval();
  const m = build({ events, requirements: { state: 'stale', path: PATH, digest: 'a'.repeat(64), approvedDigest: 'b'.repeat(64), approvalId: 'rq-1' } });
  assert.equal(m.banner.requirements.state, 'stale');
  assert.deepEqual(m.banner.requirements.cite.seqs, [seq]);
});

test('floor: a slice that declares covers shows one chip per requirement id; others show none', () => {
  const { events, seq } = withApproval();
  const m = build({ events, requirements: approved(seq) });
  assert.deepEqual(m.slices.find((s) => s.id === 'S1')!.covers, ['FR-1', 'FR-2']);
  assert.equal('covers' in m.slices.find((s) => s.id === 'S2')!, false);
  const { root } = parse(renderFloorPage(m, { mode: 'static' }));
  const lists = all(root, 'ul').filter((u) => (u.attrs['aria-label'] ?? '').startsWith('Requirements covered'));
  assert.deepEqual(lists.map((l) => l.attrs['aria-label']).sort(), ['Requirements covered by S1', 'Requirements covered by S15'].sort());
  const chips = all(lists.find((l) => l.attrs['aria-label'] === 'Requirements covered by S1')!).filter((e) => (e.attrs['class'] ?? '').split(' ').includes('chip'));
  assert.deepEqual(chips.map((c) => textOf(c).replace(/\s+/g, ' ').trim()), ['FR-1', 'FR-2']);
  for (const c of chips) assert.equal(all(c, 'svg').length, 1, 'each chip has a decorative shape and a word');
});

test('floor: covers chips are drawn even when the requirements are not approved', () => {
  const m = build({ requirements: { state: 'not_approved', path: PATH, digest: 'a'.repeat(64) } });
  assert.deepEqual(m.slices.find((s) => s.id === 'S1')!.covers, ['FR-1', 'FR-2']);
  const html = renderFloorPage(m, { mode: 'static' });
  assert.match(html, /Requirements covered by S1/);
});

test('floor: a ready slice waits on the requirements approval, not on "start", while the ledger is not approved; approved, it is startable again', () => {
  const notApproved = build({ requirements: { state: 'not_approved', path: PATH, digest: 'a'.repeat(64) } }).slices.find((s) => s.id === 'S15')!;
  assert.equal(notApproved.waitingOn.kind, 'requirements');
  assert.equal(notApproved.waitingOn.command, 'arcfactory requirements approve --as <Name>');
  assert.match(notApproved.waitingOn.text, /requirements/i);
  const { events, seq } = withApproval();
  const ok = build({ events, requirements: approved(seq) }).slices.find((s) => s.id === 'S15')!;
  assert.equal(ok.waitingOn.kind, 'start');
  assert.equal(ok.state, 'ready');
});

test('floor: a run that stopped at the requirements door is "refused", waiting on the requirements approval, with the same command', () => {
  const events = everyStateLog().map((e) => (e.sliceId === 'S8' && e.data && typeof e.data === 'object' && 'stopReason' in e.data ? { ...e, data: { ...e.data, stopReason: 'requirements_not_approved', reasons: ['requirements not approved, so no maker was started (not_approved): ...'] } } : e));
  const s = build({ events, requirements: { state: 'not_approved', path: PATH, digest: 'a'.repeat(64) } }).slices.find((x) => x.id === 'S8')!;
  assert.equal(s.state, 'refused');
  assert.equal(s.waitingOn.kind, 'requirements');
  assert.equal(s.waitingOn.command, 'arcfactory requirements approve --as <Name>');
});

test('floor: hostile ids and text in covers are escaped in the page and the attribute', () => {
  const evil = '"><script>alert(1)</script>';
  const m0 = optedIn();
  const map = { ...m0, slices: m0.slices.map((s) => (s.id === 'S1' ? { ...s, covers: [evil] } : s)) };
  const html = renderFloorPage(build({ map }), { mode: 'live' });
  assert.equal(html.includes('<script>alert(1)'), false);
  const { root } = parse(html);
  assert.equal(all(root, 'script').length, 1, 'only the one hashed script');
});

test('floor: the page stays deterministic and read-only with the ledger on it', () => {
  const { events, seq } = withApproval();
  const m = build({ events, requirements: approved(seq) });
  for (const mode of ['static', 'live'] as const) {
    const a = renderFloorPage(m, { mode });
    assert.equal(a, renderFloorPage(build({ events, requirements: approved(seq) }), { mode }));
    const { root } = parse(a);
    assert.equal(all(root, 'form').length + all(root, 'input').length, 0);
    assert.equal(all(root).filter((e) => 'style' in e.attrs || e.attrNames.some((n) => n.startsWith('on'))).length, 0);
  }
});

// ---- through the CLI: the snapshot is built from the same files and signed records `status` reads, and writes nothing -------------------

import { afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVENT_LOG } from '../../src/cli/project.ts';
import { makeHarness, mapJson, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { editFile, reqProject, REQ_FILE } from './helpers.ts';

let h: Harness | undefined;
afterEach(() => h?.cleanup());

async function snapshot(): Promise<string> {
  const out = join(h!.repo.root, 'snap.html');
  const logBefore = readFileSync(join(stateDirFor(h!), EVENT_LOG));
  const r = await h!.run('floor', '--static', '--out', out);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readFileSync(join(stateDirFor(h!), EVENT_LOG)), logBefore, 'a read-only view adds nothing to the run log');
  return readFileSync(out, 'utf8');
}

test('floor CLI: not approved, approved, then stale after an edit; and a project without the ledger says not used', async () => {
  h = reqProject();
  assert.match(await snapshot(), /Requirements NOT APPROVED/);
  const approved = await h.run('requirements', 'approve', '--as', 'richard', '--yes-risk');
  assert.equal(approved.code, 0, approved.err);
  const html = await snapshot();
  assert.match(html, /Requirements approved by richard/);
  assert.match(html, /Requirements covered by S1/);
  assert.match(html, /<span>FR-1<\/span>/);
  editFile(h, REQ_FILE, (t) => t.replace('says done', 'says finished'));
  assert.match(await snapshot(), /Requirements approval is STALE/);
  h.cleanup();
  h = undefined;
});

test('floor CLI: a project that does not opt in says the ledger is not used', async () => {
  h = makeHarness();
  h.write('.arcfactory/project.json', recipeJson());
  h.write('docs/arcfactory/map.json', mapJson());
  const html = await snapshot();
  assert.match(html, /Requirements ledger not used/);
  assert.equal(html.includes('Requirements covered by'), false);
});
