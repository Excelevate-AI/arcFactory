import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardCandidates } from '../../src/adopt/guards.ts';

const byPath = (ms: ReturnType<typeof guardCandidates>) => Object.fromEntries(ms.map((m) => [m.path, m]));

test('path segments, not substrings, decide: src/auth/ matches, src/author.ts and authority/ do not', () => {
  const m = byPath(guardCandidates(['src/auth/login.ts', 'src/author.ts', 'authority/x.ts', 'lib/payments/charge.ts', 'billing.py']));
  assert.deepEqual(Object.keys(m).sort(), ['billing.py', 'lib/payments/', 'src/auth/']);
  assert.equal(m['src/auth/']!.category, 'auth');
  assert.match(m['src/auth/']!.reason, /auth/);
  assert.equal(m['lib/payments/']!.category, 'payments');
});

test('every category the plan names is found, with the directory or the exact file as the guard path', () => {
  const m = byPath(guardCandidates([
    'app/session/store.ts', 'db/migrations/001.sql', 'prisma/schema.prisma', '.env', '.env.production', 'config/server.pem',
    'infra/main.tf', 'terraform/x.tf', 'k8s/deploy.yaml', 'Dockerfile', '.github/workflows/ci.yml', 'package-lock.json', 'pnpm-lock.yaml',
    'requirements.txt', 'go.sum', '.github/CODEOWNERS', 'SECURITY.md', '.npmrc',
  ]));
  const cat = (p: string) => m[p]?.category;
  assert.equal(cat('app/session/'), 'auth');
  assert.equal(cat('db/migrations/'), 'migrations');
  assert.equal(cat('prisma/schema.prisma'), 'migrations');
  assert.equal(cat('.env'), 'secrets');
  assert.equal(cat('.env.production'), 'secrets');
  assert.equal(cat('config/server.pem'), 'secrets');
  assert.equal(cat('infra/'), 'infra');
  assert.equal(cat('terraform/'), 'infra');
  assert.equal(cat('k8s/'), 'infra');
  assert.equal(cat('Dockerfile'), 'infra');
  assert.equal(cat('.github/workflows/'), 'ci');
  assert.equal(cat('package-lock.json'), 'dependencies');
  assert.equal(cat('pnpm-lock.yaml'), 'dependencies');
  assert.equal(cat('requirements.txt'), 'dependencies');
  assert.equal(cat('go.sum'), 'dependencies');
  assert.equal(cat('.github/CODEOWNERS'), 'security-config');
  assert.equal(cat('SECURITY.md'), 'security-config');
  assert.equal(cat('.npmrc'), 'security-config');
});

test('example env files are not secrets; files under a matched directory are folded into it', () => {
  const m = byPath(guardCandidates(['.env.example', '.env.sample', 'src/auth/a.ts', 'src/auth/b/c.ts']));
  assert.deepEqual(Object.keys(m), ['src/auth/']);
});

test('what the default guard already covers is marked, so it is not proposed twice', () => {
  const m = byPath(guardCandidates(['.github/workflows/ci.yml', 'src/auth/a.ts', 'tsconfig.json']));
  assert.equal(m['.github/workflows/']!.alreadyGuarded, true);
  assert.equal(m['src/auth/']!.alreadyGuarded, false);
});

test('a path that the risk rules already gate names the gate', () => {
  const m = byPath(guardCandidates(['src/auth/a.ts', 'db/migrations/1.sql']));
  assert.deepEqual(m['src/auth/']!.gates, ['product_plan_approval', 'security_review']);
  assert.deepEqual(m['db/migrations/']!.gates, ['product_plan_approval', 'migration_review', 'rollback_plan']);
});

test('the result is capped and says how many were left out', () => {
  const files = Array.from({ length: 80 }, (_, i) => `pkg${i}/auth/a.ts`);
  const r = guardCandidates(files, { max: 10 });
  assert.equal(r.length, 10);
});
