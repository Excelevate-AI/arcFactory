import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invokeRole, scriptedRunner, isSimulated, validateInvocation } from '../../src/bridge/index.ts';
import type { Invocation, RoleRunner } from '../../src/bridge/index.ts';
import { invocation, resultFor, HEAD } from './fixtures.ts';

const PINNED = 'arcstack-1.4.0';

function inv(over: Record<string, unknown> = {}): Invocation {
  const r = validateInvocation(invocation(over));
  if (!r.ok) throw new Error(r.errors.join(';'));
  return r.value;
}

async function blockedKind(raw: unknown, i: Invocation = inv(), opts: Record<string, unknown> = {}) {
  const out = await invokeRole(scriptedRunner(() => raw), i, { pinnedVersion: PINNED, ...opts });
  assert.equal(out.ok, false);
  return out.ok ? undefined : out.blocked;
}

test('a valid, matching result comes back as ok', async () => {
  const i = inv();
  const out = await invokeRole(scriptedRunner((x) => resultFor(x)), i, { pinnedVersion: PINNED });
  assert.equal(out.ok, true);
  assert.equal(out.ok && out.result.candidateHead, HEAD);
  assert.equal(out.ok && out.result.contextId, 'ctx-maker');
});

test('prose, null and non-objects block as malformed', async () => {
  for (const raw of ['I made the change, all green!', null, 42, undefined, []]) {
    assert.equal((await blockedKind(raw))?.kind, 'malformed');
  }
});

test('prose that merely contains JSON is not parsed', async () => {
  const prose = 'Here you go: ' + JSON.stringify(resultFor(inv()));
  assert.equal((await blockedKind(prose))?.kind, 'malformed');
});

test('schema violations block as malformed and name the problems', async () => {
  const b = await blockedKind(resultFor(inv(), { status: 'great' }));
  assert.equal(b?.kind, 'malformed');
  assert.match(b?.reason ?? '', /status/);
});

test('unknown schemaVersion and unpinned arcStack version block as unsupported_version', async () => {
  assert.equal((await blockedKind(resultFor(inv(), { schemaVersion: 2 })))?.kind, 'unsupported_version');
  assert.equal((await blockedKind(resultFor(inv(), { arcstackVersion: 'arcstack-1.5.0' })))?.kind, 'unsupported_version');
});

test('identity mismatches block: invocationId, role, stage, inputRevision', async () => {
  const i = inv();
  for (const over of [
    { invocationId: 'inv-OTHER' },
    { role: 'planner', candidateHead: undefined },
    { stage: 'verify' },
    { inputRevision: 'c'.repeat(40) },
  ]) {
    const b = await blockedKind(resultFor(i, over), i);
    assert.equal(b?.kind, 'identity_mismatch', JSON.stringify(over));
  }
});

test('a maker result without candidateHead blocks', async () => {
  const i = inv();
  const raw = resultFor(i);
  delete raw['candidateHead'];
  assert.equal((await blockedKind(raw, i))?.kind, 'malformed');
});

test('a thrown error and a rejected promise block as runner_error and never throw', async () => {
  const thrower: RoleRunner = { run: () => { throw new Error('boom'); } };
  const rejecter: RoleRunner = { run: () => Promise.reject(new Error('nope')) };
  for (const r of [thrower, rejecter]) {
    const out = await invokeRole(r, inv(), { pinnedVersion: PINNED });
    assert.equal(out.ok, false);
    assert.equal(!out.ok && out.blocked.kind, 'runner_error');
  }
  const out = await invokeRole(thrower, inv(), { pinnedVersion: PINNED });
  assert.match(!out.ok ? out.blocked.reason : '', /boom/);
});

test('an invalid invocation blocks instead of reaching the runner', async () => {
  let called = false;
  const runner: RoleRunner = { run: async () => { called = true; return {}; } };
  const bad = { ...inv(), role: 'wizard' } as unknown as Invocation;
  const out = await invokeRole(runner, bad, { pinnedVersion: PINNED });
  assert.equal(!out.ok && out.blocked.kind, 'malformed');
  assert.equal(called, false);
});

test('a runner that never answers blocks as timeout', async () => {
  const hang: RoleRunner = { run: () => new Promise(() => {}) };
  const t0 = Date.now();
  const out = await invokeRole(hang, inv(), { pinnedVersion: PINNED, timeoutMs: 50 });
  assert.equal(!out.ok && out.blocked.kind, 'timeout');
  assert.ok(Date.now() - t0 < 2000);
});

test('an explicit blocked result from the runner is returned as a result, not hidden', async () => {
  const planner = inv({ role: 'planner', stage: 'define' });
  const out = await invokeRole(
    scriptedRunner((x) => resultFor(x, { status: 'blocked', blockedReason: 'brief unreadable' })),
    planner, { pinnedVersion: PINNED });
  assert.equal(out.ok && out.result.status, 'blocked');
  assert.equal(out.ok && out.result.blockedReason, 'brief unreadable');
});

test('scriptedRunner is labelled simulated; other runners are not', () => {
  assert.equal(isSimulated(scriptedRunner(() => ({}))), true);
  assert.equal(isSimulated({ run: async () => ({}) }), false);
});

test('scriptedRunner can replay a queue of responses in order and then fails loudly', async () => {
  const i = inv();
  const r = scriptedRunner([resultFor(i, { contextId: 'one' }), resultFor(i, { contextId: 'two' })]);
  const a = await invokeRole(r, i, { pinnedVersion: PINNED });
  const b = await invokeRole(r, i, { pinnedVersion: PINNED });
  const c = await invokeRole(r, i, { pinnedVersion: PINNED });
  assert.deepEqual([a.ok && a.result.contextId, b.ok && b.result.contextId], ['one', 'two']);
  assert.equal(!c.ok && c.blocked.kind, 'runner_error');
});
