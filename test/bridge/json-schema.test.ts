import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bridgeResultJsonSchema, validateBridgeResult } from '../../src/bridge/index.ts';
import { HEAD, resultFor } from './fixtures.ts';
import { validateInvocation } from '../../src/bridge/index.ts';
import { invocation } from './fixtures.ts';

function inv(over: Record<string, unknown> = {}) {
  const r = validateInvocation(invocation(over));
  if (!r.ok) throw new Error('fixture');
  return r.value;
}

type Schema = { properties: Record<string, { enum?: string[]; const?: unknown }>; required: string[]; additionalProperties: boolean };

test('the generated schema names exactly the fields the validator accepts, and nothing else is allowed', () => {
  const s = bridgeResultJsonSchema('planner') as unknown as Schema;
  assert.equal(s.additionalProperties, false);
  // every property the schema offers is a field the validator does not call "unknown"
  const base = resultFor(inv({ role: 'planner', stage: 'discover' }));
  for (const key of Object.keys(s.properties)) {
    const probe = validateBridgeResult({ ...base, [key]: key in base ? base[key] : 'x' });
    const unknown = probe.ok ? [] : probe.errors.filter((e) => e.endsWith('unknown field'));
    assert.deepEqual(unknown, [], `${key} is accepted by the validator`);
  }
  // and a field the schema does not offer is rejected by the validator as unknown
  assert.ok(!('candidateHead' in s.properties), 'a planner schema does not offer candidateHead');
  const r = validateBridgeResult({ ...base, candidateHead: HEAD });
  assert.equal(r.ok, false);
});

test('enums come from the validator: a value the schema lists is accepted, a value it does not is rejected', () => {
  const s = bridgeResultJsonSchema('checker') as unknown as Schema;
  const base = resultFor(inv({ role: 'checker', stage: 'review' }));
  for (const status of s.properties['status']!.enum!) {
    const r = validateBridgeResult({ ...base, status, ...(status === 'blocked' ? { blockedReason: 'x' } : {}) });
    assert.equal(r.ok, true, `status ${status}`);
  }
  assert.equal(validateBridgeResult({ ...base, status: 'green' }).ok, false);
  for (const stage of s.properties['stage']!.enum!) assert.equal(validateBridgeResult({ ...base, stage }).ok, true, `stage ${stage}`);
});

test('role-specific fields: a maker must report candidateHead, only a planner may carry a route, only a checker findings', () => {
  const maker = bridgeResultJsonSchema('maker') as unknown as Schema;
  const planner = bridgeResultJsonSchema('planner') as unknown as Schema;
  const checker = bridgeResultJsonSchema('checker') as unknown as Schema;
  assert.ok('candidateHead' in maker.properties && !('candidateHead' in planner.properties));
  assert.match(JSON.stringify((maker as unknown as { allOf: unknown[] }).allOf), /"required":\["candidateHead"\]/);
  assert.ok('route' in planner.properties && !('findings' in planner.properties));
  assert.ok('findings' in checker.properties && !('route' in checker.properties));
  assert.deepEqual(maker.properties['role'], { const: 'maker' });
});

test('reviewEvidence (N7) is offered to a checker only, as an optional property whose shape matches the validator', () => {
  const checker = bridgeResultJsonSchema('checker') as unknown as Schema & { properties: Record<string, any> };
  for (const role of ['maker', 'planner', 'explorer'] as const) assert.ok(!('reviewEvidence' in (bridgeResultJsonSchema(role) as unknown as Schema).properties), role);
  const ev = checker.properties['reviewEvidence'];
  assert.equal(ev.type, 'array');
  assert.ok(!checker.required.includes('reviewEvidence'), 'optional: a checker of an unflagged slice returns none');
  assert.deepEqual(ev.items.properties['disposition'].enum, ['finding', 'no_issue']);
  assert.deepEqual(ev.items.required, ['path', 'disposition', 'excerpt']);
  assert.equal(ev.items.additionalProperties, false);
  assert.equal(ev.items.properties['excerpt'].minItems, 1);
});
