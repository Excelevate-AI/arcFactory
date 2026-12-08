import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRisk, raiseSize } from '../../src/policy/index.ts';

test('a benign feature keeps its size and has no triggers', () => {
  const r = classifyRisk({ text: 'Add a CSV export button to the report page', changedPaths: ['src/ui/report.ts'], requestedSize: 'feature' });
  assert.equal(r.size, 'feature');
  assert.equal(r.raisedFrom, undefined);
  assert.deepEqual(r.triggers, []);
  assert.deepEqual(r.requiredGates, []);
});

test('a feature touching authentication in the request text is raised to product with visible triggers and gates', () => {
  const r = classifyRisk({ text: 'Add social login with Google', requestedSize: 'feature' });
  assert.equal(r.size, 'product');
  assert.equal(r.raisedFrom, 'feature');
  assert.ok(r.triggers.some((t) => t.startsWith('authentication') && t.includes('login')), r.triggers.join('|'));
  assert.ok(r.requiredGates.includes('product_plan_approval'));
  assert.ok(r.requiredGates.includes('security_review'));
});

for (const [label, path, category] of [
  ['migrations directory', 'db/migrations/0042_add_col.sql', 'schema or migrations'],
  ['auth directory', 'src/auth/session.ts', 'authentication'],
  ['dotenv file', 'config/.env', 'secrets'],
  ['dotenv variant', '.env.production', 'secrets'],
  ['schema.sql', 'schema.sql', 'schema or migrations'],
  ['Dockerfile', 'services/api/Dockerfile', 'deployment'],
  ['GitHub workflow', '.github/workflows/release.yml', 'deployment'],
  ['terraform', 'infra/terraform/main.tf', 'deployment'],
  ['iam', 'infra/iam/roles.json', 'permissions'],
  ['payments dir', 'src/payments/charge.ts', 'payments'],
  ['Windows separators', 'src\\auth\\login.ts', 'authentication'],
] as const) {
  test(`changed path (${label}) raises a feature to product naming ${category}`, () => {
    const r = classifyRisk({ changedPaths: ['README.md', path], requestedSize: 'feature' });
    assert.equal(r.size, 'product');
    assert.ok(r.triggers.some((t) => t.startsWith(category) && t.includes('path')), r.triggers.join('|'));
  });
}

test('words that merely contain risk keywords do not trigger', () => {
  const r = classifyRisk({ text: 'Credit the author in the footer and git checkout the branch', requestedSize: 'feature' });
  assert.equal(r.size, 'feature');
  assert.deepEqual(r.triggers, []);
});

test('a size is never lowered, even when nothing is risky', () => {
  const r = classifyRisk({ text: 'tweak copy', requestedSize: 'product' });
  assert.equal(r.size, 'product');
  assert.equal(r.raisedFrom, undefined);
  assert.ok(r.requiredGates.includes('product_plan_approval'));
  assert.equal(raiseSize('product', 'spike'), 'product');
  assert.equal(raiseSize('spike', 'feature'), 'feature');
});

test('a spike touching schema is raised to feature, but to product for authentication, payments, PII or secrets', () => {
  assert.equal(classifyRisk({ changedPaths: ['migrations/1.sql'], requestedSize: 'spike' }).size, 'feature');
  assert.equal(classifyRisk({ text: 'prototype the deploy script', requestedSize: 'spike' }).size, 'feature');
  for (const text of ['spike a password reset', 'try Stripe payments', 'prototype storing personal data', 'read the API key from disk']) {
    assert.equal(classifyRisk({ text, requestedSize: 'spike' }).size, 'product', text);
  }
});

test('the job adds its own gate without changing size', () => {
  const r = classifyRisk({ text: 'cut the 1.2 release', requestedSize: 'feature', job: 'ship' });
  assert.equal(r.size, 'feature');
  assert.deepEqual(r.requiredGates, ['human_release_authority']);
});
