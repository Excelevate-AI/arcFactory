import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { runDoctor } from '../../src/doctor/index.ts';
import { renderStatus, projectStatus } from '../../src/status/index.ts';
import { runnerDigest } from '../../src/boundary/digest.ts';
import { gatherBoundary } from '../../src/boundary/enforce.ts';
import { initApprovalKey, openApprovalSigner, openRunStore } from '../../src/store/index.ts';
import { receiptEvent } from '../../src/boundary/receipt.ts';
import type { ProjectPolicy } from '../../src/domain/types.ts';
import { GOOD_PROBES, recipeText, resolver, sandbox } from '../doctor/helpers.ts';
import type { Sandbox } from '../doctor/helpers.ts';
import { policy as basePolicy } from '../status/fixtures.ts';
import { at, clockAt, DAY, failed, passing, receiptEnv, T0 } from './helpers.ts';
import type { ReceiptEnv } from './helpers.ts';

// Status and doctor, below the CLI: the boundary is always stated, never decides admission, and never writes.

let e: ReceiptEnv | undefined;
let sb: Sandbox | undefined;
afterEach(() => { e?.done(); sb?.cleanup(); e = undefined; sb = undefined; });

const flat = (s: string): string => s.replace(/\s+/g, ' ');
const evidenceFor = (env: ReceiptEnv, digest: string, over: { now?: Date; runnerInjected?: boolean } = {}) => gatherBoundary({
  events: env.events(), projectId: 'proj-1', runnerDigest: digest, now: over.now ?? at(DAY), verify: env.verifier, runnerInjected: over.runnerInjected ?? false,
});
const statusOf = (policy: ProjectPolicy, boundary?: ReturnType<typeof evidenceFor>) => projectStatus({ map: null, policy, events: [], now: T0, ...(boundary ? { boundary } : {}) });

test('status: a caller that supplied no boundary evidence still gets a "not verified" line, never a missing one', () => {
  const m = statusOf(basePolicy);
  assert.equal(m.boundary.verified, false);
  assert.equal(m.boundary.reason, 'not_supplied');
  assert.match(m.boundary.line, /^Boundary: not verified: no boundary evidence was supplied; run arcfactory boundary-check\./);
  assert.match(flat(renderStatus(m)), /Boundary: not verified: no boundary evidence was supplied; run arcfactory boundary-check\./);
});

test('status: when it is required for the project it says so, and which class made it so', () => {
  const need = (c: ProjectPolicy['repositoryClass']) => flat(statusOf({ ...basePolicy, ...(c ? { repositoryClass: c } : {}) }).boundary.line);
  for (const c of ['internal', 'client', 'public'] as const) assert.match(need(c), new RegExp(`Required for every run: the project declares repositoryClass "${c}"`), c);
  assert.match(need(undefined), /Required for autonomous runs; not required for guided runs \(repositoryClass not declared\)\./);
  assert.match(need('fictional'), /Required for autonomous runs; not required for guided runs \(repositoryClass "fictional"\)\./);
});

test('status: verified evidence shows the receipt, its period, and cites the receipt event by sequence number', () => {
  e = receiptEnv();
  const seq = e.append(passing());
  const m = statusOf(basePolicy, evidenceFor(e, passing().runnerDigest));
  assert.equal(m.boundary.verified, true);
  assert.equal(m.boundary.reason, null);
  assert.equal(m.boundary.source, `event ${seq}`);
  assert.match(m.boundary.line, /^Boundary: verified for this runner: receipt br-[0-9a-f]{10} checked 2026-12-06T10:00:00\.000Z, valid until 2026-12-13T10:00:00\.000Z \(a measurement of one configuration, not a guarantee\)\./);
  const screen = flat(renderStatus(m));
  assert.ok(screen.includes(`[source: event ${seq}]`));
});

test('status: every not-verified reason is shown with its plain words and the repair command', () => {
  e = receiptEnv();
  e.append(failed());
  const m = statusOf(basePolicy, evidenceFor(e, failed().runnerDigest));
  assert.equal(m.boundary.reason, 'failed');
  assert.match(m.boundary.line, /not verified: the latest boundary measurement found this runner leaking; run arcfactory boundary-check\./);
});

test('status: the screen keeps a timestamp whole when the line wraps', () => {
  e = receiptEnv();
  e.append(passing());
  const screen = renderStatus(statusOf(basePolicy, evidenceFor(e, passing().runnerDigest)));
  for (const stamp of ['2026-12-06T10:00:00.000Z', '2026-12-13T10:00:00.000Z']) assert.ok(screen.includes(stamp), `${stamp} is not split across lines`);
  for (const l of screen.split('\n')) assert.ok(l.length <= 80, `line over 80 columns: ${l}`);
});

// ---- doctor -------------------------------------------------------------------------------------------------------------------------

async function doctor(over: { policy?: Record<string, unknown>; now?: string } = {}) {
  const s = sb!;
  s.write('.arcfactory/project.json', recipeText({ checks: [{ id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true }], ...(over.policy ?? {}) }));
  return runDoctor({
    repoRoot: s.repo, stateDirResolver: resolver(s.state), probes: GOOD_PROBES, clock: clockAt(over.now ?? T0), env: { PATH: dirname(process.execPath) },
  });
}

test('doctor: with no run state it warns (never blocks), names the repair, and does not create the state directory', async () => {
  sb = sandbox();
  const report = await doctor();
  const item = report.items.find((i) => i.id === 'boundary')!;
  assert.equal(item.status, 'warn');
  assert.equal(item.stage, 'runner');
  assert.equal(item.blocksMaker, undefined);
  assert.match(item.message, /^Boundary not verified: no boundary receipt has been recorded for this runner; run arcfactory boundary-check\./);
  assert.match(item.message, /Required for autonomous runs; not required for guided runs/);
  assert.match(item.repair!, /^Run "arcfactory boundary-check --yes-risk" to measure the configured maker runner/);
  assert.equal(report.canAdmitMaker, true, 'doctor must not block admission for guided fictional use');
  assert.equal(existsSync(sb.state), false, 'read-only: it created nothing');
});

test('doctor: a declared client repository changes the words (required) but still never blocks', async () => {
  sb = sandbox();
  const report = await doctor({ policy: { repositoryClass: 'client' } });
  const item = report.items.find((i) => i.id === 'boundary')!;
  assert.equal(item.status, 'warn');
  assert.match(item.message, /Required for every run: the project declares repositoryClass "client"/);
  assert.equal(report.canAdmitMaker, true);
});

test('doctor: ok with a current passing receipt for the exact runner digest, warn once the runner changes or the receipt expires', async () => {
  sb = sandbox();
  const env = { PATH: dirname(process.execPath) };
  const writeReceipt = () => {
    const signer = openApprovalSigner({ stateDir: sb!.state });
    const store = openRunStore(sb!.state, clockAt(T0));
    assert.ok(signer.ok && store.ok);
    const digest = runnerDigest({ command: process.execPath, args: ['role.mjs'] }, process.platform, { cwd: sb!.repo, env });
    store.value.append(receiptEvent(signer.value, passing({ projectId: 'proj-alpha', runnerDigest: digest, platform: process.platform })));
  };
  sb.write('role.mjs', 'export {};\n');
  assert.ok(initApprovalKey({ stateDir: sb.state, clock: clockAt(T0) }).ok);
  const withRunner = { runner: { command: process.execPath, args: ['role.mjs'] } };
  writeReceipt();
  const fresh = await doctor({ policy: withRunner });
  assert.equal(fresh.items.find((i) => i.id === 'boundary')!.status, 'ok');
  assert.match(fresh.items.find((i) => i.id === 'boundary')!.message, /^Boundary verified for this runner: receipt br-[0-9a-f]{10} checked 2026-12-06T10:00:00\.000Z, valid until 2026-12-13T10:00:00\.000Z/);

  sb.write('role.mjs', 'export const changed = true;\n');
  const changed = await doctor({ policy: withRunner });
  assert.equal(changed.items.find((i) => i.id === 'boundary')!.status, 'warn');
  assert.match(changed.items.find((i) => i.id === 'boundary')!.message, /the runner config or executable changed since it was measured/);

  sb.write('role.mjs', 'export {};\n');
  const expired = await doctor({ policy: withRunner, now: new Date(Date.parse(T0) + 8 * DAY).toISOString() });
  assert.equal(expired.items.find((i) => i.id === 'boundary')!.status, 'warn');
  assert.match(expired.items.find((i) => i.id === 'boundary')!.message, /expired/);
});
