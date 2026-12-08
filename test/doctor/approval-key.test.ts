// N10 (WP3): doctor reports the approval key in each state and never creates anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runDoctor } from '../../src/doctor/index.ts';
import { approvalKeyFile, createApprovalKey, initApprovalKey, openRunStore } from '../../src/store/index.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from './helpers.ts';

const env = { PATH: dirname(process.execPath) };
const clock = { now: () => new Date('2026-12-06T10:00:00.000Z') };
const keyItem = (r: Awaited<ReturnType<typeof runDoctor>>) => r.items.find((i) => i.id === 'approval-key')!;
async function doctor(sb: ReturnType<typeof sandbox>) {
  sb.write('.arcfactory/project.json', recipeText({ checks: [{ id: 'unit', kind: 'test', command: 'node', args: ['-e', 'process.exit(0)'], timeoutMs: 10000, required: true }] }));
  return runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: GOOD_PROBES, platform: 'linux', env });
}

test('no key yet: warn, with the repair "arcfactory init"; nothing is created', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const item = keyItem(await doctor(sb));
  assert.equal(item.status, 'warn');
  assert.match(item.message, /no approval key/i);
  assert.match(item.repair ?? '', /arcfactory init/);
  assert.equal(existsSync(sb.state), false);
  assert.equal(existsSync(approvalKeyFile({ stateDir: sb.state })), false);
});

test('a key arcfactory init created and recorded: ok, showing its fingerprint', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const made = initApprovalKey({ stateDir: sb.state, clock });
  assert.ok(made.ok && made.value.kind === 'created');
  const item = keyItem(await doctor(sb));
  assert.equal(item.status, 'ok');
  assert.match(item.message, new RegExp(`${made.value.fingerprint}`));
  assert.match(item.message, /created by arcfactory init at 2026-12-06T10:00:00\.000Z/);
  // The control needs the simulated POSIX host to resolve `node` through an exec bit; NTFS has none (the key item above is still asserted on every platform).
  if (process.platform !== 'win32') assert.equal((await doctor(sb)).canAdmitMaker, true, 'control: with a recorded key and a required check nothing blocks admission');
});

test('a key with no creation record: blocked for approvals, precise reason, repair is --rotate-key', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  assert.ok(createApprovalKey({ stateDir: sb.state }).ok);
  const r = await doctor(sb);
  const item = keyItem(r);
  assert.equal(item.status, 'blocked');
  assert.match(item.message, /the approval key was not created by arcfactory init, or was replaced/);
  assert.match(item.repair ?? '', /arcfactory init --rotate-key/);
  assert.equal(r.canAdmitMaker, false, 'a blocked item stops admission like every other blocked item');
});

test('a key whose fingerprint differs from the recorded one: blocked, same reason', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  assert.ok(initApprovalKey({ stateDir: sb.state, clock }).ok);
  writeFileSync(approvalKeyFile({ stateDir: sb.state }), `${'cd'.repeat(32)}\n`);
  const item = keyItem(await doctor(sb));
  assert.equal(item.status, 'blocked');
  assert.match(item.message, /was not created by arcfactory init, or was replaced/);
  assert.match(item.repair ?? '', /--rotate-key/);
});

test('a malformed key file is blocked with a repair, never replaced; a record without a key is a plain warn', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const file = approvalKeyFile({ stateDir: sb.state });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'not a key');
  const item = keyItem(await doctor(sb));
  assert.equal(item.status, 'blocked');
  assert.match(item.message, /malformed/);
  assert.match(item.repair ?? '', /--rotate-key/);

  const sb2 = sandbox(); t.after(sb2.cleanup);
  const s = openRunStore(sb2.state, clock);
  assert.ok(s.ok);
  s.value.append({ type: 'key.created', runId: 'project-key', data: { fingerprint: 'a'.repeat(16), createdBy: 'arcfactory', createdAt: '2026-12-06T10:00:00.000Z' } });
  assert.equal(keyItem(await doctor(sb2)).status, 'warn', 'a record whose key is gone: run init to create a new one');
});

test('no approval-key item when the recipe is unreadable (the state directory is project-scoped)', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: GOOD_PROBES, platform: 'linux', env });
  assert.equal(r.items.find((i) => i.id === 'approval-key'), undefined);
});
