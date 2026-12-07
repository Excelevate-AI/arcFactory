import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPacket, exportPacket } from '../../src/packet/index.ts';
import type { Manifest } from '../../src/packet/index.ts';
import { map, policy, readyInput, slice } from './fixtures.ts';

function sandbox() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'af-export-')));
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}
function repoWithProject(root: string, name: string, projectId: string | null) {
  const repo = path.join(root, name);
  mkdirSync(path.join(repo, '.arcfactory'), { recursive: true });
  if (projectId !== null) writeFileSync(path.join(repo, '.arcfactory', 'project.json'), JSON.stringify({ projectId }));
  return repo;
}
const yes = () => true;
const listAll = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];

test('an approved export writes the three files under <slice>-<head7> after the manifest is confirmed', async () => {
  const { root, done } = sandbox();
  try {
    const repo = repoWithProject(root, 'repo-a', 'proj-alpha');
    const dest = path.join(repo, 'docs', 'proof');
    const packet = buildPacket(readyInput());
    const calls: { manifest: Manifest; dest: string; existedWhenAsked: boolean }[] = [];
    const res = await exportPacket(packet, {
      destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha',
      confirmManifest: (manifest, d) => {
        calls.push({ manifest, dest: d, existedWhenAsked: existsSync(dest) });
        return true;
      },
    });
    assert.equal(res.ok, true);
    const out = path.join(dest, 'S1-1234567');
    assert.deepEqual(listAll(dest), ['S1-1234567', path.join('S1-1234567', 'manifest.json'),
      path.join('S1-1234567', 'proof-packet.json'), path.join('S1-1234567', 'proof-packet.md')]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.dest, out);
    assert.equal(calls[0]!.existedWhenAsked, false);
    assert.deepEqual(calls[0]!.manifest, packet.manifest);
    assert.equal(readFileSync(path.join(out, 'proof-packet.md'), 'utf8'), packet.markdown);
    assert.deepEqual(JSON.parse(readFileSync(path.join(out, 'proof-packet.json'), 'utf8')), packet.json);
    assert.deepEqual(JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8')), packet.manifest);
  } finally { done(); }
});

test('a declined manifest writes nothing', async () => {
  const { root, done } = sandbox();
  try {
    const repo = repoWithProject(root, 'repo-a', 'proj-alpha');
    const dest = path.join(repo, 'docs', 'proof');
    const res = await exportPacket(buildPacket(readyInput()), {
      destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', confirmManifest: async () => false,
    });
    assert.equal(res.ok, false);
    assert.match(res.ok ? '' : res.errors.join(' '), /not confirmed/);
    assert.deepEqual(listAll(dest), []);
  } finally { done(); }
});

test('a destination outside the approved list is refused before the manifest is shown', async () => {
  const { root, done } = sandbox();
  try {
    const approved = path.join(root, 'approved');
    const other = path.join(root, 'elsewhere');
    mkdirSync(approved); mkdirSync(other);
    let asked = false;
    const res = await exportPacket(buildPacket(readyInput()), {
      destination: other, approvedDestinations: [approved], projectId: 'proj-alpha',
      confirmManifest: () => { asked = true; return true; },
    });
    assert.equal(res.ok, false);
    assert.equal(asked, false);
    assert.deepEqual(listAll(other), []);
  } finally { done(); }
});

test('dot-dot segments cannot climb out of an approved directory', async () => {
  const { root, done } = sandbox();
  try {
    const approved = path.join(root, 'approved');
    mkdirSync(approved); mkdirSync(path.join(root, 'secret-area'));
    const sneaky = approved + path.sep + '..' + path.sep + 'secret-area';
    const res = await exportPacket(buildPacket(readyInput()), {
      destination: sneaky, approvedDestinations: [approved], projectId: 'proj-alpha', confirmManifest: yes,
    });
    assert.equal(res.ok, false);
    assert.deepEqual(listAll(path.join(root, 'secret-area')), []);
  } finally { done(); }
});

test('a symlink inside an approved directory cannot redirect the export outside it', async (t) => {
  const { root, done } = sandbox();
  try {
    const approved = path.join(root, 'approved');
    const outside = path.join(root, 'outside');
    mkdirSync(approved); mkdirSync(outside);
    try { symlinkSync(outside, path.join(approved, 'link'), 'junction'); } catch { t.skip('cannot create symlinks here'); return; }
    const res = await exportPacket(buildPacket(readyInput()), {
      destination: path.join(approved, 'link', 'proof'), approvedDestinations: [approved], projectId: 'proj-alpha',
      confirmManifest: yes,
    });
    assert.equal(res.ok, false);
    assert.deepEqual(listAll(outside), []);
  } finally { done(); }
});

test('a pre-planted symlink at the output file is replaced, never followed', async (t) => {
  const { root, done } = sandbox();
  try {
    const approved = path.join(root, 'approved');
    const victim = path.join(root, 'victim.txt');
    mkdirSync(path.join(approved, 'S1-1234567'), { recursive: true });
    writeFileSync(victim, 'untouched');
    try { symlinkSync(victim, path.join(approved, 'S1-1234567', 'proof-packet.md'), 'file'); } catch { t.skip('cannot create symlinks here'); return; }
    const res = await exportPacket(buildPacket(readyInput()), {
      destination: approved, approvedDestinations: [approved], projectId: 'proj-alpha', confirmManifest: yes,
    });
    assert.equal(res.ok, true);
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');
  } finally { done(); }
});

test('two-project isolation: project A material is refused in project B and nothing is written', async () => {
  const { root, done } = sandbox();
  try {
    const repoA = repoWithProject(root, 'repo-a', 'proj-alpha');
    const repoB = repoWithProject(root, 'repo-b', 'proj-beta');
    const destB = path.join(repoB, 'docs', 'proof');
    const packetA = buildPacket(readyInput());
    let asked = false;
    const res = await exportPacket(packetA, {
      destination: destB, approvedDestinations: [destB, path.join(repoA, 'docs', 'proof')], projectId: 'proj-alpha',
      confirmManifest: () => { asked = true; return true; },
    });
    assert.equal(res.ok, false);
    assert.match(res.ok ? '' : res.errors.join(' '), /proj-beta/);
    assert.equal(asked, false);
    assert.deepEqual(listAll(repoB), ['.arcfactory', path.join('.arcfactory', 'project.json')]);

    // Project B's own packet goes to B and A's tree stays empty of B material.
    const packetB = buildPacket(readyInput({
      map: { ...map, projectId: 'proj-beta', outcome: 'Beta outcome' },
      policy: { ...policy, projectId: 'proj-beta' },
      slice: { ...slice, id: 'S1' },
    }));
    const ok = await exportPacket(packetB, {
      destination: destB, approvedDestinations: [destB], projectId: 'proj-beta', confirmManifest: yes,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(listAll(path.join(repoA, 'docs')), []);
  } finally { done(); }
});

test('the caller projectId must match the packet projectId; an unreadable project.json refuses', async () => {
  const { root, done } = sandbox();
  try {
    const repo = repoWithProject(root, 'repo-a', null);
    writeFileSync(path.join(repo, '.arcfactory', 'project.json'), '{not json');
    const dest = path.join(repo, 'proof');
    const mismatch = await exportPacket(buildPacket(readyInput()), {
      destination: dest, approvedDestinations: [dest], projectId: 'proj-other', confirmManifest: yes,
    });
    assert.equal(mismatch.ok, false);
    const unreadable = await exportPacket(buildPacket(readyInput()), {
      destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', confirmManifest: yes,
    });
    assert.equal(unreadable.ok, false);
    assert.deepEqual(listAll(dest), []);
  } finally { done(); }
});

test('a packet altered after it was built is refused because it no longer matches its manifest', async () => {
  const { root, done } = sandbox();
  try {
    const dest = path.join(root, 'out');
    mkdirSync(dest);
    const packet = buildPacket(readyInput());
    const res = await exportPacket({ ...packet, markdown: packet.markdown + '\nINJECTED' }, {
      destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', confirmManifest: yes,
    });
    assert.equal(res.ok, false);
    assert.deepEqual(listAll(dest), []);
  } finally { done(); }
});

test('an approval, when supplied, must be for export_packet to this destination and candidate', async () => {
  const { root, done } = sandbox();
  try {
    const dest = path.join(root, 'out');
    mkdirSync(dest);
    const packet = buildPacket(readyInput());
    const approval = {
      id: 'ap-9', approver: 'richard', action: 'export_packet', target: dest, scope: 'slice:S1',
      candidateHead: packet.json.candidate.head, runId: 'run-1',
      grantedAt: '2026-12-06T10:00:00.000Z', expiresAt: '2026-12-06T12:00:00.000Z',
    };
    const base = { destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', confirmManifest: yes };
    assert.equal((await exportPacket(packet, { ...base, approval: { ...approval, action: 'merge' } })).ok, false);
    assert.equal((await exportPacket(packet, { ...base, approval: { ...approval, candidateHead: 'c'.repeat(40) } })).ok, false);
    assert.equal((await exportPacket(packet, { ...base, approval: { ...approval, target: path.join(root, 'else') } })).ok, false);
    assert.deepEqual(listAll(dest), []);
    assert.equal((await exportPacket(packet, { ...base, approval })).ok, true);
  } finally { done(); }
});

test('a slice id that is not a plain name cannot steer the output directory', async () => {
  const { root, done } = sandbox();
  try {
    const dest = path.join(root, 'out');
    mkdirSync(dest);
    const evil = buildPacket(readyInput({
      slice: { ...slice, id: '../escape' }, candidate: { ...readyInput().candidate, sliceId: '../escape' },
      map: { ...map, slices: [{ ...slice, id: '../escape' }] },
    }));
    const res = await exportPacket(evil, {
      destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', confirmManifest: yes,
    });
    assert.equal(res.ok, false);
    assert.deepEqual(listAll(root), ['out']);
  } finally { done(); }
});

// ---- D16: an export made under an approval no longer lists that approval as pending ----
test('exporting under an export_packet approval drops that approval (and its waiting line) from the exported packet, with a matching manifest', async () => {
  const { root, done } = sandbox();
  try {
    const repo = repoWithProject(root, 'repo-a', 'proj-alpha');
    const dest = path.join(repo, 'docs', 'proof');
    const other = path.join(repo, 'elsewhere');
    const head = readyInput().candidate.head;
    const packet = buildPacket(readyInput({
      pendingApprovals: [{ action: 'export_packet', target: dest }, { action: 'open_draft_pr', target: 'origin/x' }, { action: 'export_packet', target: other }],
      knownGaps: [`waiting for owner: Approve export_packet on ${dest}, scope slice:S1, run run-1. Expires with this run.`, 'check lint is optional and was not run'],
    }));
    const approval = { id: 'ap-1', approver: 'richard', action: 'export_packet', target: dest, scope: 'slice:S1', candidateHead: head, planRevision: 3, runId: 'run-1', grantedAt: '2026-12-06T10:00:00.000Z', expiresAt: '2026-12-06T11:00:00.000Z' };
    let shown: Manifest | undefined;
    const res = await exportPacket(packet, { destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', approval, confirmManifest: (m) => { shown = m; return true; } });
    assert.equal(res.ok, true);
    const out = path.join(dest, 'S1-1234567');
    const json = JSON.parse(readFileSync(path.join(out, 'proof-packet.json'), 'utf8')) as { pendingApprovals: Array<{ action: string; target: string }>; knownGaps: string[] };
    assert.deepEqual(json.pendingApprovals, [{ action: 'open_draft_pr', target: 'origin/x' }, { action: 'export_packet', target: other }]);
    assert.deepEqual(json.knownGaps, ['check lint is optional and was not run']);
    const md = readFileSync(path.join(out, 'proof-packet.md'), 'utf8');
    assert.ok(!md.includes(`export_packet | ${dest}`) && md.includes('open_draft_pr'));
    const written = JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8')) as Manifest;
    assert.deepEqual(written, shown);
    for (const f of written.files) assert.equal(sha(readFileSync(path.join(out, f.path), 'utf8')), f.digest);
  } finally { done(); }
});

test('an export into a sub-directory of the approved destination also satisfies the pending approval for the destination', async () => {
  const { root, done } = sandbox();
  try {
    const repo = repoWithProject(root, 'repo-a', 'proj-alpha');
    const dest = path.join(repo, 'docs', 'proof');
    const sub = path.join(dest, 'team-a');
    const packet = buildPacket(readyInput({ pendingApprovals: [{ action: 'export_packet', target: dest }] }));
    const approval = { id: 'ap-1', approver: 'richard', action: 'export_packet', target: sub, scope: 'slice:S1', candidateHead: packet.json.candidate.head, planRevision: 3, runId: 'run-1', grantedAt: '2026-12-06T10:00:00.000Z', expiresAt: '2026-12-06T11:00:00.000Z' };
    assert.equal((await exportPacket(packet, { destination: sub, approvedDestinations: [dest], projectId: 'proj-alpha', approval, confirmManifest: yes })).ok, true);
    const json = JSON.parse(readFileSync(path.join(sub, 'S1-1234567', 'proof-packet.json'), 'utf8')) as { pendingApprovals: unknown[] };
    assert.deepEqual(json.pendingApprovals, []);
  } finally { done(); }
});

// ---- D20: an approved destination that is itself a link ----
test('an approved destination that is a symlink to somewhere else is refused and nothing is written', { skip: process.platform === 'win32' }, async () => {
  const { root, done } = sandbox();
  try {
    const repo = repoWithProject(root, 'repo-a', 'proj-alpha');
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(path.join(repo, 'docs'), { recursive: true });
    const dest = path.join(repo, 'docs', 'proof');
    symlinkSync(outside, dest);
    const res = await exportPacket(buildPacket(readyInput()), { destination: dest, approvedDestinations: [dest], projectId: 'proj-alpha', confirmManifest: yes });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.errors.join(' '), /symbolic link or junction/);
    assert.deepEqual(readdirSync(outside), []);
  } finally { done(); }
});

import { sha256Hex as sha } from '../../src/domain/digest.ts';
