import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveMap, readMap, renderMapMarkdown, reviseMap, writeMap } from '../../src/plan/index.ts';
import { privateDocAssistantMap } from './fixtures.ts';

async function repo(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'arcfactory-plan-'));
}
const mapPath = (root: string) => join(root, 'docs', 'arcfactory', 'map.json');

test('writeMap then readMap round-trips the map', async () => {
  const root = await repo();
  try {
    const map = privateDocAssistantMap();
    const w = await writeMap(root, map);
    assert.deepEqual(w, { ok: true, value: mapPath(root) });
    assert.deepEqual(await readMap(root), { ok: true, value: map });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('map.json is canonical: sorted keys, two-space indent, one trailing newline', async () => {
  const root = await repo();
  try {
    await writeMap(root, privateDocAssistantMap({ constraints: ['one'] }));
    const text = await readFile(mapPath(root), 'utf8');
    assert.ok(text.startsWith('{\n  "acceptance": [\n    {\n      "checkIds": [\n        "CHK-identity"\n      ],\n      "id": "AC-1",'));
    assert.ok(text.endsWith('}\n') && !text.endsWith('}\n\n'));
    assert.ok(text.indexOf('"approval"') < text.indexOf('"constraints"'));
    assert.ok(text.indexOf('"constraints"') < text.indexOf('"job"'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writing is deterministic regardless of the key order of the input', async () => {
  const root = await repo();
  try {
    const a = privateDocAssistantMap();
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(a).reverse())));
    await writeMap(root, a);
    const first = await readFile(mapPath(root), 'utf8');
    await writeMap(root, reordered);
    assert.equal(await readFile(mapPath(root), 'utf8'), first);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeMap refuses to overwrite a higher on-disk revision', async () => {
  const root = await repo();
  try {
    const r1 = privateDocAssistantMap();
    const r2 = reviseMap(r1, { ...r1, outcome: 'Changed outcome.' }, { at: '2026-12-02T00:00:00.000Z' }).map;
    assert.equal(r2.revision, 2);
    await writeMap(root, r2);
    const before = await readFile(mapPath(root), 'utf8');
    const r = await writeMap(root, r1);
    assert.deepEqual(r, { ok: false, errors: ['refusing to overwrite map.json: on-disk revision 2 is higher than revision 1'] });
    assert.equal(await readFile(mapPath(root), 'utf8'), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeMap allows the same or a higher revision (approval recorded at the same revision)', async () => {
  const root = await repo();
  try {
    const proposal = privateDocAssistantMap();
    await writeMap(root, proposal);
    const approved = approveMap(proposal, { approver: 'richard', at: '2026-12-02T00:00:00.000Z', approvalId: 'appr-1' });
    assert.ok(approved.ok);
    if (approved.ok) assert.equal((await writeMap(root, approved.value)).ok, true);
    const back = await readMap(root);
    assert.ok(back.ok);
    if (back.ok) assert.equal(back.value.approval?.approvalId, 'appr-1');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeMap refuses to replace a file it cannot read', async () => {
  const root = await repo();
  try {
    await mkdir(join(root, 'docs', 'arcfactory'), { recursive: true });
    await writeFile(mapPath(root), '{ not json');
    const r = await writeMap(root, privateDocAssistantMap());
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.errors[0]!.startsWith('refusing to overwrite map.json: existing file is unreadable'));
    assert.equal(await readFile(mapPath(root), 'utf8'), '{ not json');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeMap refuses a map that does not validate and leaves the disk alone', async () => {
  const root = await repo();
  try {
    const map = privateDocAssistantMap();
    map.slices[0]!.allowedPaths = [];
    const r = await writeMap(root, map);
    assert.deepEqual(r, { ok: false, errors: ['slice S1 has empty allowedPaths; a slice needs an explicit scope'] });
    await assert.rejects(readFile(mapPath(root), 'utf8'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('readMap reports a missing file and an invalid file as errors', async () => {
  const root = await repo();
  try {
    const missing = await readMap(root);
    assert.deepEqual(missing, { ok: false, errors: [`map not found: ${mapPath(root)}`] });
    await mkdir(join(root, 'docs', 'arcfactory'), { recursive: true });
    await writeFile(mapPath(root), '{"revision": 0}');
    const bad = await readMap(root);
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.ok(bad.errors.includes('revision must be an integer >= 1, got 0'));
    await writeFile(mapPath(root), 'garbage');
    const garbage = await readMap(root);
    assert.equal(garbage.ok, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeMap also writes the rendered map.md next to map.json', async () => {
  const root = await repo();
  try {
    const map = privateDocAssistantMap();
    await writeMap(root, map);
    assert.equal(await readFile(join(root, 'docs', 'arcfactory', 'map.md'), 'utf8'), renderMapMarkdown(map));
  } finally { await rm(root, { recursive: true, force: true }); }
});

// --- renderMapMarkdown

test('an unapproved map renders as a proposal with direct slice and acceptance ids', () => {
  const md = renderMapMarkdown(privateDocAssistantMap());
  assert.ok(md.startsWith('# Project map: private-doc-assistant\n'));
  assert.ok(md.includes('**Status: PROPOSAL, not approved** (revision 1)'));
  assert.ok(md.includes('## Acceptance'));
  assert.ok(md.includes('| ID | Acceptance | Checks |'));
  assert.ok(md.includes('| AC-2 | A user from another team receives no excerpt and no document title (denial case). | CHK-tenant-denial |'));
  assert.ok(md.includes('## Slices'));
  assert.ok(md.includes('| ID | Title | Depends on | Acceptance | Owner | Allowed paths |'));
  assert.ok(md.includes('| S3 | Citation endpoint | S1, S2 | AC-3 | richard | src/api/, test/api/ |'));
  assert.ok(md.includes('## Trust boundaries'));
  assert.ok(md.includes('- Tenant (team) boundary around every document read'));
  assert.ok(md.indexOf('| S1 |') < md.indexOf('| S4 |'));
});

test('an approved map states the approved revision, approver and time', () => {
  const approved = approveMap(privateDocAssistantMap(), { approver: 'richard', at: '2026-12-02T10:00:00.000Z', approvalId: 'appr-1' });
  assert.ok(approved.ok);
  if (approved.ok) {
    const md = renderMapMarkdown(approved.value);
    assert.ok(md.includes('**Status: approved revision 1** by richard at 2026-12-02T10:00:00.000Z (appr-1)'));
    assert.ok(!md.includes('PROPOSAL'));
  }
});

test('an approval of an older revision renders as a proposal and says so', () => {
  const map = privateDocAssistantMap({ revision: 2, approval: { approvalId: 'appr-1', approver: 'richard', planRevision: 1, at: '2026-12-02T10:00:00.000Z' } });
  const md = renderMapMarkdown(map);
  assert.ok(md.includes('**Status: PROPOSAL, not approved** (revision 2; the approval of revision 1 no longer applies)'));
});

test('pipes and newlines in cell text cannot break a table row', () => {
  const map = privateDocAssistantMap();
  map.acceptance[0]!.text = 'a | b\nc';
  const md = renderMapMarkdown(map);
  assert.ok(md.includes('| AC-1 | a \\| b c | CHK-identity |'));
});

test('writeMap keeps map.json as the record in force when map.md cannot be written, and says so', async () => {
  const root = await repo();
  try {
    await mkdir(join(root, 'docs', 'arcfactory', 'map.md'), { recursive: true }); // a directory where the file should go
    const map = privateDocAssistantMap();
    const warnings: string[] = [];
    const w = await writeMap(root, map, { onWarning: (x) => warnings.push(x) });
    assert.equal(w.ok, true);
    assert.deepEqual(await readMap(root), { ok: true, value: map });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /map\.md was not updated/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
