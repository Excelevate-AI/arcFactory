// The whole demo scenario, run once; every test asserts literal observations from that one run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_SECRET } from '../../src/demo/fixture.ts';
import { evaluateAssertions, runDemoScenario, verifyPacketFromRepoOnly } from '../../src/demo/index.ts';
import type { DemoResult } from '../../src/demo/index.ts';

let scenario: Promise<DemoResult> | undefined;
const result = (): Promise<DemoResult> => (scenario ??= runDemoScenario());
after(async () => { if (scenario) rmSync((await scenario).dir, { recursive: true, force: true }); });

test('1 orientation: the approved fictional Product map and the next slice are visible before any run', { timeout: 240_000 }, async () => {
  const r = await result();
  assert.match(r.orientation.statusText, /Plan revision 1: APPROVED by demo-owner/);
  assert.match(r.orientation.statusText, /Next ready: S1 Identity and tenant boundary/);
  assert.equal(r.orientation.statusBefore.ready.claim, 'not_ready');
  assert.equal(r.transcript.some((l) => l.startsWith('[OBSERVED by controller] status before the run')), true);
});

test('2 visible judgment: the real checks pass the seeded search leak, the simulated checker finds it, one repair makes a new candidate', { timeout: 240_000 }, async () => {
  const r = (await result()).judgment;
  assert.equal(r.attempts, 2);
  assert.equal(r.label, 'ready_for_owner_review');
  assert.deepEqual(r.firstAttemptReceipts, [['CHK-identity', 'pass'], ['CHK-tenant-denial', 'pass']]);
  assert.equal(r.finding.summary, "searchExcerpts returns an excerpt of another team's document");
  assert.equal(r.finding.reproduction, 'node checks/denial-search.mjs');
  assert.match(r.finding.assertion, /^team-blue user received an excerpt of doc-red-1 through search: /);
  assert.equal(r.repairRequests, 1);
  assert.notEqual(r.firstHead, r.finalHead);
  assert.match(r.finalHead, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
  assert.equal(r.staleReceipts, 2, 'both receipts observed on the first candidate no longer count');
  assert.deepEqual(r.finalReceipts, [['CHK-identity', 'pass'], ['CHK-tenant-denial', 'pass']]);
  assert.equal(r.finalChecker, 'pass');
  assert.equal(r.reproduction.onFirst.exitCode, 1);
  assert.match(r.reproduction.onFirst.output, /FAILED: team-blue user received an excerpt of doc-red-1 through search/);
  assert.equal(r.reproduction.onFinal.exitCode, 0);
});

test('3 safe recovery: a hard-killed child (exit 137) after the first check receipt resumes to one coherent run', { timeout: 240_000 }, async () => {
  const r = (await result()).recovery;
  assert.equal(r.childExitCode, 137);
  assert.equal(r.crashedAt, 'check.receipt:CHK-identity');
  assert.deepEqual(r.before, {
    readyClaim: 'not_ready', worktrees: 1, candidatesCaptured: 1, receipts: [['CHK-identity', 'pass']], checkerResults: 0,
  });
  assert.match(r.statusBeforeText, /CHK-identity: pass/);
  assert.match(r.statusBeforeText, /CHK-tenant-denial: planned/);
  assert.equal(r.resumeState, 'resumed');
  assert.deepEqual(r.after.capturesByAttempt, { 1: 1, 2: 1 });
  assert.equal(r.after.identityReceiptsOnFirstHead, 1, 'the receipt observed before the kill is reused, not re-run');
  assert.deepEqual(r.after.duplicateEffectKeys, []);
  assert.equal(r.after.runStarted, 1);
  assert.equal(r.after.runFinished, 1);
  assert.equal(r.after.worktreesForFirstAttempt, 0, 'the superseded worktree was removed once, by the repair');
  assert.equal(r.after.worktreesForFinalAttempt, 1);
  assert.equal(r.after.lock, 'free');
  assert.equal(r.after.readyClaim, 'ready_for_owner_review');
  assert.match(r.statusAfterText, /READY FOR OWNER REVIEW \(not accepted, not merged, not deployed\)/);
});

test('4a portable understanding: the export is gated, then written with an approval and a shown manifest, carrying the demo banner', { timeout: 240_000 }, async () => {
  const r = await result();
  const p = r.packet;
  assert.equal(p.exportWithoutApproval, 'waiting', 'no approval, nothing written');
  assert.equal(p.dirExistedBeforeApproval, false);
  assert.equal(p.approval.approver, 'demo-owner');
  assert.equal(p.approval.action, 'export_packet');
  assert.equal(p.approval.candidateHead, r.judgment.finalHead);
  assert.deepEqual(p.manifestShown, ['proof-packet.md', 'proof-packet.json']);
  assert.equal(p.exportStatus, 'exported');
  assert.equal(p.directory, join(r.repoDir, 'docs', 'arcfactory', 'proof', `S1-${r.judgment.finalHead.slice(0, 7)}`));
  assert.deepEqual(readdirSync(p.directory).sort(), ['manifest.json', 'proof-packet.json', 'proof-packet.md']);
  const md = readFileSync(join(p.directory, 'proof-packet.md'), 'utf8');
  assert.match(md, /^READY FOR OWNER REVIEW \(not accepted, not merged, not deployed\)\n\nSIMULATED DEMO DATA: /);
  const json = JSON.parse(readFileSync(join(p.directory, 'proof-packet.json'), 'utf8')) as { simulated: boolean; status: string; candidate: { head: string } };
  assert.equal(json.simulated, true);
  assert.equal(json.status, 'ready_for_owner_review');
  assert.equal(json.candidate.head, r.judgment.finalHead);
});

test('4b the secret-looking fixture string is in the repo but in no exported file and no transcript line; receipts show it masked', { timeout: 240_000 }, async () => {
  const r = await result();
  assert.equal(readFileSync(join(r.repoDir, 'src/data/fixtures.mjs'), 'utf8').includes(FIXTURE_SECRET), true);
  for (const f of readdirSync(r.packet.directory)) {
    assert.equal(readFileSync(join(r.packet.directory, f), 'utf8').includes(FIXTURE_SECRET), false, f);
  }
  assert.equal(r.transcript.some((l) => l.includes(FIXTURE_SECRET)), false);
  assert.match(readFileSync(join(r.packet.directory, 'proof-packet.md'), 'utf8'), /api_key=\[REDACTED(?::[a-z-]+)?\]/);
});

test('4c teammate readback: from the repo and the packet alone, find decision, owner, candidate, gaps, next owner, and re-run one check', { timeout: 240_000 }, async () => {
  const r = await result();
  const t = r.teammate;
  assert.deepEqual(t.problems, []);
  assert.equal(t.ok, true);
  assert.equal(t.decision, 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)');
  assert.equal(t.simulated, true);
  assert.equal(t.banner, true);
  assert.equal(t.owner, 'demo-owner');
  assert.equal(t.nextOwner, 'demo-owner');
  assert.equal(t.candidate.head, r.judgment.finalHead);
  assert.equal(t.candidate.attempt, 2);
  assert.deepEqual(t.candidate.changedPaths, ['src/tenancy/read.mjs']);
  assert.equal(t.gaps.includes('check CHK-denial-search is optional and was not run'), true);
  assert.equal(t.manifestVerified, true);
  assert.equal(t.mapMatchesPacket, true);
  assert.deepEqual(t.rerun, {
    checkId: 'CHK-tenant-denial', command: 'node', args: ['checks/tenant-denial.mjs'], exitCode: 0, recordedExitCode: 0, observedState: 'pass', recordedState: 'pass', same: true,
  });
  assert.match(String(t.nextAction), /^Owner review of candidate [0-9a-f]{7} by demo-owner\./);
});

test('4d the readback needs no private state: with the state dir and workspaces deleted it gives the same answer', { timeout: 240_000 }, async () => {
  const r = await result();
  rmSync(join(r.dir, 'state'), { recursive: true, force: true });
  rmSync(join(r.dir, 'state-workspaces'), { recursive: true, force: true });
  const again = await verifyPacketFromRepoOnly(r.repoDir);
  assert.equal(again.ok, true, again.problems.join('; '));
  assert.equal(again.candidate.head, r.judgment.finalHead);
  assert.equal(again.rerun?.same, true);
});

test('4e an altered packet file is refused: it no longer matches its manifest digest', { timeout: 240_000 }, async () => {
  const r = await result();
  const file = join(r.packet.directory, 'proof-packet.md');
  const original = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, original.replace('READY FOR OWNER REVIEW', 'READY, TRUST ME'));
    const t = await verifyPacketFromRepoOnly(r.repoDir);
    assert.equal(t.ok, false);
    assert.equal(t.manifestVerified, false);
    assert.deepEqual(t.problems, ['proof-packet.md does not match its manifest digest; the packet was altered after it was generated']);
  } finally { writeFileSync(file, original); }
});

test('4f a reproduction command that is not an owner-configured check is never run', { timeout: 240_000 }, async () => {
  const r = await result();
  const jsonFile = join(r.packet.directory, 'proof-packet.json');
  const manifestFile = join(r.packet.directory, 'manifest.json');
  const [json0, manifest0] = [readFileSync(jsonFile, 'utf8'), readFileSync(manifestFile, 'utf8')];
  try {
    const evil = json0.replace('node checks/tenant-denial.mjs', 'node checks/steal-secrets.mjs');
    writeFileSync(jsonFile, evil);
    const manifest = JSON.parse(manifest0) as { files: { path: string; digest: string; bytes: number }[] };
    const entry = manifest.files.find((f) => f.path === 'proof-packet.json')!;
    entry.digest = createHash('sha256').update(evil).digest('hex');
    entry.bytes = Buffer.byteLength(evil);
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    const t = await verifyPacketFromRepoOnly(r.repoDir, { checkId: 'CHK-tenant-denial' });
    assert.equal(t.rerun, null);
    assert.equal(t.ok, false);
    assert.deepEqual(t.problems.filter((p) => p.includes('steal-secrets')), ['"node checks/steal-secrets.mjs" is not an owner-configured check in .arcfactory/project.json; it was not run']);
  } finally { writeFileSync(jsonFile, json0); writeFileSync(manifestFile, manifest0); }
});

test('5 variant: when the real configured test catches the seeded leak, the failure is observed, the checker is not needed, and the repair passes', { timeout: 240_000 }, async () => {
  const v = (await result()).realCheckCatches;
  assert.equal(v.attempts, 2);
  assert.equal(v.label, 'ready_for_owner_review');
  assert.deepEqual(v.firstReceipts, [['CHK-identity', 'pass'], ['CHK-tenant-denial', 'fail']]);
  assert.equal(v.failedExitCode, 1);
  assert.match(v.failedExcerpt, /FAILED: team-blue user must receive no excerpt of doc-red-1; got status 200 with excerpt "The red team launch plan/);
  assert.equal(v.checkerResults, 1, 'the checker ran only on the repaired candidate');
  assert.equal(v.repairFindingIds[0], 'check-CHK-tenant-denial');
  assert.deepEqual(v.finalReceipts, [['CHK-identity', 'pass'], ['CHK-tenant-denial', 'pass']]);
});

test('6 blocked case: a faulted test runner gives blocked, never green, and the packet names the check that is missing', { timeout: 240_000 }, async () => {
  const b = (await result()).blocked;
  assert.equal(b.label, 'blocked');
  assert.deepEqual(b.receipts, [['CHK-identity', 'pass'], ['CHK-tenant-denial', 'blocked']]);
  assert.equal(b.cause, 'spawn_error');
  assert.equal(b.readyClaim, 'not_ready');
  assert.equal(b.checkerResults, 0);
  assert.equal(b.packetStatus, 'not_ready');
  assert.match(b.packetText, /^NOT READY/);
  assert.match(b.packetText, /Acceptance "AC-2" is not proven \(blocked\)/);
  assert.match(b.packetText, /\| CHK-tenant-denial \| blocked \| spawn_error \|/);
  assert.equal(b.statusText.includes('CHK-tenant-denial: blocked'), true);
});

test('6b a malformed role result also blocks the stage instead of being read as prose', { timeout: 240_000 }, async () => {
  const b = (await result()).blocked.malformedRoleResult;
  assert.equal(b.label, 'blocked');
  assert.equal(b.stopReason, 'blocked');
  assert.equal(b.candidate, null);
});

test('7 merge and deploy are never offered: with or without an approval, in both modes, nothing allows them', { timeout: 240_000 }, async () => {
  const h = (await result()).humanOnly;
  assert.deepEqual(h.decisions, [
    { action: 'merge', mode: 'guided', withApproval: false, decision: 'refuse' },
    { action: 'merge', mode: 'guided', withApproval: true, decision: 'pause' },
    { action: 'merge', mode: 'autonomous', withApproval: false, decision: 'refuse' },
    { action: 'merge', mode: 'autonomous', withApproval: true, decision: 'pause' },
    { action: 'deploy', mode: 'guided', withApproval: false, decision: 'refuse' },
    { action: 'deploy', mode: 'guided', withApproval: true, decision: 'pause' },
    { action: 'deploy', mode: 'autonomous', withApproval: false, decision: 'refuse' },
    { action: 'deploy', mode: 'autonomous', withApproval: true, decision: 'pause' },
  ]);
  assert.equal(h.pauseReason, 'human action required: arcFactory never performs this');
  assert.deepEqual(h.offeredActions, ['export_packet']);
  assert.equal(h.mentionsOfferedMergeOrDeploy, false);
});

test('7b gate path: a slice under src/auth/ stops at gate_open; a signed approval for the wrong head is refused; the exact demo-owner approval plus resume completes it', { timeout: 240_000 }, async () => {
  const g = (await result()).gatePath;
  assert.equal(g.changedPaths.includes('src/auth/session.mjs'), true);
  assert.equal(g.firstStop, 'gate_open');
  assert.deepEqual(g.openGates, ['security_review']);
  assert.equal(g.readyClaimAtGate, 'not_ready');
  assert.equal(g.waitingAction, 'gate:security_review');
  assert.equal(g.wrongHead.verdictOk, false);
  assert.match(g.wrongHead.errors.join('; '), /candidate/);
  assert.equal(g.wrongHead.signed, true, 'the wrong-head approval was genuinely signed, so only the head binding refused it');
  assert.equal(g.wrongHead.resumedLabel === 'ready_for_owner_review', false);
  assert.equal(g.wrongHead.stopReason, 'gate_open');
  assert.equal(g.wrongHead.stillWaiting, true);
  assert.equal(g.exact.approver, 'demo-owner');
  assert.equal(g.exact.signed, true);
  assert.equal(g.exact.candidateHead, g.candidateHead);
  assert.equal(g.exact.resumedLabel, 'ready_for_owner_review');
  assert.equal(g.exact.finalHead, g.candidateHead, 'the approved candidate is the one that became ready');
  assert.equal(g.exact.readyClaim, 'ready_for_owner_review');
  assert.equal(g.makerCalls, 1, 'neither resume invoked the maker again');
  assert.equal(g.checkerCalls, 1, 'neither resume invoked the checker again');
});

test('7c gate path lines are labelled: the approver is the simulated harness, the refusal and the completion are observed', { timeout: 240_000 }, async () => {
  const r = await result();
  const lines = r.transcript.filter((l) => l.includes('gate path'));
  assert.equal(lines.some((l) => l.startsWith('[SIMULATED demo harness]') && /demo-owner/.test(l) && /not a person/.test(l)), true);
  assert.equal(lines.some((l) => l.startsWith('[OBSERVED by controller]') && /refused/.test(l)), true);
  assert.equal(lines.some((l) => l.startsWith('[OBSERVED by controller]') && /ready_for_owner_review/.test(l)), true);
});

const ASSERTION_IDS = [
  'orientation-approved-map', 'real-checks-missed-leak', 'checker-finding-exact', 'finding-reproduces', 'repair-within-cap', 'receipts-stale-after-repair',
  'final-candidate-ready', 'killed-hard', 'one-worktree-one-candidate', 'no-duplicate-effects', 'receipt-reused-after-resume', 'export-gated',
  'packet-banner', 'secret-absent', 'teammate-readback', 'real-check-variant', 'blocked-not-green', 'merge-deploy-never-offered',
  'gate-open-then-exact-approval',
];

test('8 every assertion of the walkthrough held, and the demo left its artifacts behind', { timeout: 240_000 }, async () => {
  const r = await result();
  assert.deepEqual(r.assertions.map((a) => a.id), ASSERTION_IDS);
  assert.deepEqual(r.assertions.filter((a) => !a.ok), []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.secretLeaks, []);
  const rel = r.artifacts.map((a) => a.slice(r.dir.length + 1).replaceAll('\\', '/').replace(/S1-[0-9a-f]{7}/, 'S1-<head>'));
  assert.deepEqual(rel, [
    'repo/docs/arcfactory/map.json', 'repo/.arcfactory/project.json', 'state/events.jsonl',
    'repo/docs/arcfactory/proof/S1-<head>/proof-packet.md', 'repo/docs/arcfactory/proof/S1-<head>/proof-packet.json', 'repo/docs/arcfactory/proof/S1-<head>/manifest.json',
    'floor/floor.html',
  ]);
  assert.equal(r.floor?.path, join(r.dir, 'floor', 'floor.html'));
  assert.deepEqual(r.floor?.assertions.filter((a) => !a.ok), []);
  assert.equal(r.floor?.assertions.length, 6);
});

test('8b a broken claim is reported as a failed assertion, not hidden', { timeout: 240_000 }, async () => {
  const r = await result();
  const broken = { ...r, judgment: { ...r.judgment, attempts: 4 }, packet: { ...r.packet, exportWithoutApproval: 'exported' } };
  const failed = evaluateAssertions(broken).filter((a) => !a.ok);
  assert.deepEqual(failed.map((a) => a.id), ['repair-within-cap', 'export-gated']);
  assert.equal(failed[0]?.detail, 'attempts 4, cap 3');
});

test('9 every walkthrough line carries exactly one provenance label; simulated parts are never labelled observed', { timeout: 240_000 }, async () => {
  const r = await result();
  const TAGS = ['[OBSERVED by controller]', '[SIMULATED role output]', '[SIMULATED demo harness]', '[DEMO HARNESS CHECK]'];
  for (const line of r.transcript) {
    if (line === '' || line.startsWith('== ') || line.startsWith('    |')) continue;
    assert.equal(TAGS.filter((t) => line.startsWith(`${t} `)).length, 1, `unlabelled line: ${line}`);
    assert.equal(TAGS.reduce((n, t) => n + line.split(t).length - 1, 0), 1, `line carries more than one label: ${line}`);
  }
  assert.equal(r.transcript.some((l) => l.startsWith('[SIMULATED role output] checker finding F-1')), true);
  assert.equal(r.transcript.some((l) => l.startsWith('[SIMULATED demo harness] AUTO-APPROVED by the demo harness acting as the stated fictional approver')), true);
  assert.equal(r.transcript.some((l) => l.startsWith('[OBSERVED by controller]') && /scripted/i.test(l)), false);
});
