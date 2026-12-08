// The demo's fictional repository: synthetic private-document citation endpoint with a tenant boundary.
// Everything is generated into a temp dir; the checks run here are real processes against real files.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDemoRepo, AUTH_FILE, authSources, FIXTURE_SECRET } from '../../src/demo/fixture.ts';
import { isApproved, readMap } from '../../src/plan/index.ts';
import { approveDemoPlan, demoKeysDir } from '../../src/demo/approval.ts';
import { systemClock } from '../../src/domain/types.ts';
import { loadPolicy } from '../../src/project/index.ts';

const scratch: string[] = [];
function temp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'arcf-demo-fx-')));
  scratch.push(d);
  return d;
}
after(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('createDemoRepo: a clean git repo whose base commit holds an owner-approved Product map and owner-configured checks', async () => {
  const repo = await createDemoRepo(temp());
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), repo.base);
  assert.equal(git(repo.root, 'status', '--porcelain'), '');

  const map = await readMap(repo.root);
  assert.equal(map.ok, true);
  if (!map.ok) return;
  assert.equal(map.value.projectId, 'private-doc-assistant-demo');
  assert.equal(map.value.size, 'product');
  assert.equal(isApproved(map.value, []), false, 'the approval block in the file approves nothing on its own (N12)');
  const records = approveDemoPlan(map.value, join(temp(), 'state'), demoKeysDir(temp()), systemClock);
  assert.equal(isApproved(map.value, records), true, 'the demo owner\'s signed record, read back through the ledger, approves exactly this map');
  assert.equal(map.value.approval?.approver, 'demo-owner');
  assert.deepEqual(map.value.slices.map((s) => s.id), ['S1', 'S2', 'S3', 'S4']);

  const policy = loadPolicy(repo.root);
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  assert.deepEqual(policy.value.checks.map((c) => [c.id, c.required]), [
    ['CHK-identity', true], ['CHK-tenant-denial', true], ['CHK-denial-search', false],
  ]);
  assert.equal(policy.value.checks[0]?.command, 'node');
  assert.deepEqual(policy.value.exportDestinations, ['docs/arcfactory/proof']);
  assert.equal(policy.value.allowPush, false);
});

/** Put `source` at the slice's file in a throwaway checkout of the base, then run a repo script with real node. */
async function runWith(source: string, script: string): Promise<{ code: number; out: string }> {
  const repo = await createDemoRepo(temp());
  mkdirSync(dirname(join(repo.root, AUTH_FILE)), { recursive: true });
  writeFileSync(join(repo.root, AUTH_FILE), source);
  const r = spawnSync('node', [script], { cwd: repo.root, encoding: 'utf8' });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

test('the correct implementation passes every configured check, including the optional search check', async () => {
  for (const script of ['checks/identity.mjs', 'checks/tenant-denial.mjs', 'checks/denial-search.mjs']) {
    const r = await runWith(authSources.good, script);
    assert.equal(r.code, 0, `${script}: ${r.out}`);
  }
});

test('seeded leak A (search path): both required checks still pass, only the optional search check sees it', async () => {
  assert.equal((await runWith(authSources.leakySearch, 'checks/identity.mjs')).code, 0);
  assert.equal((await runWith(authSources.leakySearch, 'checks/tenant-denial.mjs')).code, 0);
  const probe = await runWith(authSources.leakySearch, 'checks/denial-search.mjs');
  assert.equal(probe.code, 1);
  assert.match(probe.out, /FAILED: team-blue user received an excerpt of doc-red-1 through search/);
});

test('seeded leak B (direct read): the configured tenant-denial check fails with the exact assertion', async () => {
  const r = await runWith(authSources.leakyRead, 'checks/tenant-denial.mjs');
  assert.equal(r.code, 1);
  assert.match(r.out, /FAILED: team-blue user must receive no excerpt of doc-red-1; got status 200/);
});

test('the base commit has no auth module, so no check passes before the maker acts', async () => {
  const repo = await createDemoRepo(temp());
  const r = spawnSync('node', ['checks/identity.mjs'], { cwd: repo.root, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
});

test('the synthetic fixture holds a fake credential that no generated artifact may repeat', async () => {
  const repo = await createDemoRepo(temp());
  assert.match(FIXTURE_SECRET, /^sk-demo-fixture-/);
  assert.equal(readFileSync(join(repo.root, 'src/data/fixtures.mjs'), 'utf8').includes(FIXTURE_SECRET), true);
});
