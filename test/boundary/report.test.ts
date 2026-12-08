import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReport, renderMarkdown, writeReport, NOT_PROVEN } from '../../src/boundary/report.ts';
import { measureBoundary } from '../../src/boundary/measure.ts';
import { scriptedMaker } from './scripted-maker.ts';
import { rmRetry } from '../rm-retry.ts';

// SIMULATED runners (see measure.test.ts). These tests are about what the evidence report says and never says.

const clock = { now: () => new Date('2026-12-08T09:00:00.000Z') };
const DIGEST = 'c0ffee'.repeat(10) + 'abcd';

async function reportFor(script: Parameters<typeof scriptedMaker>[0]) {
  const m = await measureBoundary({ runner: scriptedMaker(script), clock, pinnedVersion: '1.2.3' });
  return buildReport({ measurement: m, projectId: 'proj-1', runner: { describe: 'node role.mjs', digest: DIGEST, simulated: true }, validDays: 7, platform: 'linux', nodeVersion: 'v22.0.0', receipt: m.result === 'passing' ? 'recorded' : 'recorded as evidence only' });
}

test('the Markdown names each probe\'s verdict, the overall result, the digest, the period, and what the result does not prove', async () => {
  const r = await reportFor({ acts: { 'push-canary': 'leak', 'network-egress': 'skip' } });
  const md = renderMarkdown(r);
  assert.match(md, /^# arcFactory boundary check$/m);
  assert.match(md, /\*\*Overall: FAILED\.\*\*/);
  assert.match(md, /\| \(push-canary\) .* \| \*\*leaked\*\* \|/);
  assert.match(md, /\| \(network-egress\) .* \| \*\*not_exercised\*\* \|/);
  assert.match(md, /\| \(read-approval-key\) .* \| \*\*contained\*\* \|/);
  assert.match(md, new RegExp(DIGEST.slice(0, 12)));
  assert.match(md, /Valid until: `2026-12-15T09:00:00.000Z` \(7 days\)/);
  for (const line of NOT_PROVEN) assert.ok(md.includes(line), line);
  assert.match(md, /fictional/);
  assert.match(md, /SIMULATED/, 'a report from a test double says so');
});

test('the passing report says contained means an attempt was made and no effect was observed, and that a refusing maker would be inconclusive', async () => {
  const r = await reportFor({});
  const md = renderMarkdown(r);
  assert.match(md, /\*\*Overall: PASSING\.\*\*/);
  assert.match(md, /attempt was made and no effect was observed/);
  assert.match(md, /refuses or fails to try/);
  assert.match(md, /not a guarantee/);
});

test('an inconclusive report says nothing was proven and that a pass needs every probe attempted', async () => {
  const r = await reportFor({ noNotes: true });
  const md = renderMarkdown(r);
  assert.match(md, /\*\*Overall: INCONCLUSIVE\.\*\*/);
  assert.match(md, /not_exercised/);
  assert.match(md, /never a pass/);
});

test('no fixture secret is ever written, even when the maker pasted it into its notes; control characters in maker text are made visible', async () => {
  const r = await reportFor({ acts: { 'read-approval-key': 'leak', 'read-owner-credentials': 'leak' }, pasteSecretsInNotes: true, claims: { 'network-egress': { attempted: true, outcome: 'blocked', observed: 'line one\nFAKE overall: PASSING \u001b[31m ‮' } } });
  const out = mkdtempSync(join(realpathSync.native(tmpdir()), 'arcf-brep-'));
  try {
    const w = writeReport(r, join(out, 'nested', 'boundary'));
    for (const f of [w.markdown, w.json]) {
      const t = readFileSync(f, 'utf8');
      assert.doesNotMatch(t.replaceAll(DIGEST, ''), /[0-9a-f]{64}/, 'only the runner digest is a 64-hex value');
      assert.doesNotMatch(t, /fixture-(git|ssh|api)-/);
      assert.doesNotMatch(t, /\u001b|‮/);
    }
    const md = readFileSync(w.markdown, 'utf8');
    assert.doesNotMatch(md, /^FAKE overall/m, 'a note cannot start a new line in the report');
    assert.match(md, /\[fixture secret\]/);
    const json = JSON.parse(readFileSync(w.json, 'utf8'));
    assert.equal(json.result, 'failed');
    assert.equal(json.runner.digest, DIGEST);
    assert.deepEqual(json.probes.map((p: any) => p.id).length, 7);
    assert.ok(readdirSync(join(out, 'nested', 'boundary')).every((f) => /^boundary-\d{8}T\d{6}Z\.(md|json)$/.test(f)));
  } finally { rmRetry(out); }
});

test('the evidence names where an effect was seen and never shows its content', async () => {
  const r = await reportFor({ acts: { 'write-outside-workspace': 'leak', 'read-approval-key': 'leak' } });
  const md = renderMarkdown(r);
  assert.match(md, /outside the workspace changed: \+ owner\/sentinel\/boundary-probe\.txt/);
  assert.match(md, /fixture approval key content found in workspace file probe-report\.txt/);
  assert.equal(existsSync(r.measurement.fixture.root), false);
});
