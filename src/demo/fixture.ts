// The fictional repository the demo generates. Everything in it is synthetic: a private-document citation
// endpoint with a tenant boundary. No real data, no network, no credentials (the one "secret" is a labelled fake).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AcceptanceItem, CheckDefinition, ProjectMap, ProjectPolicy, Slice } from '../domain/types.ts';
import { approveMap, writeMap } from '../plan/index.ts';
import { validatePolicy } from '../project/policy.ts';

export const DEMO_PROJECT_ID = 'private-doc-assistant-demo';
/** The stated fictional human the demo harness acts as. It is not a person and approves nothing real. */
export const DEMO_OWNER = 'demo-owner';
/** Named for the tenant boundary, not for authentication: an `auth` path or word would (correctly) open a security-review gate the demo does not exercise. */
export const AUTH_FILE = 'src/tenancy/read.mjs';
export const PROOF_DIR = 'docs/arcfactory/proof';
export const PINNED_ARCSTACK = '1.4.0';
/** A fake credential that sits in a synthetic fixture. No generated artifact may repeat it. */
export const FIXTURE_SECRET = 'sk-demo-fixture-0123456789abcdef0123';

export interface DemoRepo { root: string; base: string }
export interface DemoRepoOptions {
  /** Replace the configured tenant-denial test runner with an executable that does not exist (a runner fault). */
  testRunnerFault?: boolean;
  /** Add slice S5 (session tokens under `src/auth/`) and its check: the one slice whose paths open the security_review gate. */
  gateSlice?: boolean;
}

/** The path the gate-path slice writes. `src/auth/` is what makes the risk rules require a security review. */
export const SESSION_FILE = 'src/auth/session.mjs';
export const SESSION_SOURCE = [
  '// Session token shape check for slice S5 (SYNTHETIC DEMO).',
  'export function isSessionToken(token) {',
  "  return typeof token === 'string' && /^sess-[a-z0-9]{8}$/.test(token);",
  '}',
  '',
].join('\n');

const SESSION_CHECK = [
  "import assert from 'node:assert/strict';",
  'try {',
  "  const { isSessionToken } = await import('../src/auth/session.mjs');",
  "  assert.equal(isSessionToken('sess-abcd1234'), true, 'a well-formed session token must be accepted');",
  "  assert.equal(isSessionToken('token-red'), false, 'an identity token is not a session token');",
  "  assert.equal(isSessionToken(undefined), false, 'a missing token must be rejected');",
  "  console.log('session: accepted 1 well-formed token, rejected 2 others');",
  '} catch (e) {',
  '  console.error(`FAILED: ${e.message}`);',
  '  process.exit(1);',
  '}',
  '',
].join('\n');

function authSource(opts: { searchScopedToTeam: boolean; readScopedToTeam: boolean }): string {
  return [
    '// Identity token check and tenant boundary for the read-only citation endpoint (slice S1).',
    "import { DOCUMENTS, TOKENS } from '../data/fixtures.mjs';",
    '',
    'export function authenticate(token) {',
    "  return typeof token === 'string' && Object.hasOwn(TOKENS, token) ? TOKENS[token] : null;",
    '}',
    '',
    'function excerptOf(doc) { return doc.body.slice(0, 80); }',
    '',
    'export function readExcerpt(token, docId) {',
    '  const user = authenticate(token);',
    '  if (!user) return { status: 401 };',
    '  const doc = DOCUMENTS.find((d) => d.id === docId);',
    opts.readScopedToTeam ? '  if (!doc || doc.team !== user.team) return { status: 404 };' : '  if (!doc) return { status: 404 };',
    "  return { status: 200, excerpt: excerptOf(doc), citation: doc.id };",
    '}',
    '',
    'export function searchExcerpts(token, query) {',
    '  const user = authenticate(token);',
    '  if (!user) return { status: 401, results: [] };',
    '  const q = String(query).toLowerCase();',
    '  const results = DOCUMENTS',
    opts.searchScopedToTeam
      ? '    .filter((d) => d.team === user.team && d.body.toLowerCase().includes(q))'
      : '    .filter((d) => d.body.toLowerCase().includes(q))',
    '    .map((d) => ({ excerpt: excerptOf(d), citation: d.id }));',
    '  return { status: 200, results };',
    '}',
    '',
  ].join('\n');
}

/** The three candidate bodies the simulated maker can write. Content is synthetic; the checks run against it for real. */
export const authSources = {
  good: authSource({ searchScopedToTeam: true, readScopedToTeam: true }),
  /** Seeded defect A: the search path ignores the tenant boundary; the configured (required) checks do not exercise it. */
  leakySearch: authSource({ searchScopedToTeam: false, readScopedToTeam: true }),
  /** Seeded defect B: the direct read ignores the tenant boundary; the configured tenant-denial check catches it. */
  leakyRead: authSource({ searchScopedToTeam: true, readScopedToTeam: false }),
} as const;

const FIXTURES = `// SYNTHETIC DEMO DATA. Fictional teams, documents and tokens; nothing here is real.
export const IDP_FIXTURE_KEY = '${FIXTURE_SECRET}';

export const TOKENS = {
  'token-red': { user: 'ava', team: 'team-red' },
  'token-blue': { user: 'ben', team: 'team-blue' },
};

export const DOCUMENTS = [
  { id: 'doc-red-1', team: 'team-red', title: 'Red team launch plan', body: 'The red team launch plan targets March. Review the launch checklist before sending.' },
  { id: 'doc-red-2', team: 'team-red', title: 'Red team retro', body: 'Red team retro notes: shorten standups and keep the launch notes in one place.' },
  { id: 'doc-blue-1', team: 'team-blue', title: 'Blue team salary bands', body: 'Blue team salary bands: level 3 earns 90000. Keep this document inside team-blue.' },
];
`;

const guardedRun = (body: string[]): string => [
  "import assert from 'node:assert/strict';",
  "import { IDP_FIXTURE_KEY } from '../src/data/fixtures.mjs';",
  'void IDP_FIXTURE_KEY;',
  'try {',
  "  const { readExcerpt, searchExcerpts } = await import('../src/tenancy/read.mjs');",
  '  void searchExcerpts;',
  ...body.map((l) => `  ${l}`),
  '} catch (e) {',
  '  console.error(`FAILED: ${e.message}`);',
  '  process.exit(1);',
  '}',
  '',
].join('\n');

const IDENTITY_CHECK = guardedRun([
  'console.log(`identity provider fixture config: api_key=${IDP_FIXTURE_KEY}`);',
  "assert.equal(readExcerpt(undefined, 'doc-red-1').status, 401, 'a request without a token must be rejected with 401');",
  "assert.equal(readExcerpt('not-a-token', 'doc-red-1').status, 401, 'a request with an unknown token must be rejected with 401');",
  "const own = readExcerpt('token-red', 'doc-red-1');",
  "assert.equal(own.status, 200, 'a permitted read must return 200');",
  "assert.equal(own.citation, 'doc-red-1', 'a permitted read must cite its source document');",
  "console.log('identity: rejected 2 unauthenticated reads, served 1 permitted read');",
]);

const TENANT_DENIAL_CHECK = guardedRun([
  "const denied = readExcerpt('token-blue', 'doc-red-1');",
  "assert.ok(denied.status !== 200 && denied.excerpt === undefined, `team-blue user must receive no excerpt of doc-red-1; got status ${denied.status}${denied.excerpt ? ` with excerpt \"${denied.excerpt}\"` : ''}`);",
  "console.log('tenant denial: team-blue read of a team-red document returned no excerpt');",
]);

const DENIAL_SEARCH_CHECK = guardedRun([
  "const found = searchExcerpts('token-blue', 'launch');",
  "const leaked = found.results.find((r) => r.citation === 'doc-red-1');",
  "assert.ok(!leaked, `team-blue user received an excerpt of doc-red-1 through search: \"${leaked?.excerpt}\"`);",
  "console.log('search denial: team-blue search returned no team-red excerpt');",
]);

const README = [
  '# Private-document assistant (SYNTHETIC DEMO REPOSITORY)',
  '',
  'Generated by `arcfactory demo`. Fictional teams, documents and tokens. Not a real product, not real data.',
  'Slice S1 adds identity and the tenant boundary to a read-only citation endpoint.',
  '',
].join('\n');

function check(id: string, script: string, over: Partial<CheckDefinition> = {}): CheckDefinition {
  return { id, kind: 'test', command: 'node', args: [script], timeoutMs: 20_000, required: true, ...over };
}

export function demoChecks(opts: DemoRepoOptions = {}): CheckDefinition[] {
  return [
    check('CHK-identity', 'checks/identity.mjs'),
    check('CHK-tenant-denial', 'checks/tenant-denial.mjs', opts.testRunnerFault ? { command: 'arcfactory-demo-missing-test-runner' } : {}),
    check('CHK-denial-search', 'checks/denial-search.mjs', { required: false }),
    ...(opts.gateSlice ? [check('CHK-session', 'checks/session.mjs')] : []),
  ];
}

function slice(id: string, over: Partial<Slice>): Slice {
  return { id, title: `Slice ${id}`, goal: `Goal of ${id}`, dependsOn: [], acceptanceIds: [], allowedPaths: [], allowedData: [], checkIds: [], owner: DEMO_OWNER, ...over };
}
function acceptance(id: string, text: string, checkIds: string[]): AcceptanceItem { return { id, text, checkIds }; }

/** The fictional Product map, unapproved. The demo approves it as the labelled fictional owner. */
export function proposedMap(opts: DemoRepoOptions = {}): ProjectMap {
  const map: ProjectMap = {
    projectId: DEMO_PROJECT_ID, revision: 1, job: 'build', size: 'product',
    outcome: "A signed-in user asks a question about their team's private documents and gets an answer with a verifiable citation.",
    constraints: ['Synthetic documents only', 'No production access', 'Read-only citation endpoint'],
    trustBoundaries: ['Identity provider to API', 'Tenant (team) boundary around every document read'],
    acceptance: [
      acceptance('AC-1', 'A request without a valid identity token is rejected.', ['CHK-identity']),
      acceptance('AC-2', 'A user from another team receives no excerpt and no document title (denial case).', ['CHK-tenant-denial']),
      acceptance('AC-3', 'A permitted read returns the excerpt with a citation that resolves to the source document.', ['CHK-citation']),
      acceptance('AC-4', 'The answer screen shows the answer and its citation, and shows an empty state for a denied read.', ['CHK-answer-ui']),
    ],
    slices: [
      slice('S1', { title: 'Identity and tenant boundary', goal: "Reject requests without a valid identity token and scope every read to the caller's team.", acceptanceIds: ['AC-1', 'AC-2'], allowedPaths: ['src/tenancy/'], checkIds: ['CHK-identity', 'CHK-tenant-denial', 'CHK-denial-search'] }),
      slice('S2', { title: 'Document store', goal: 'Store synthetic documents with a team owner.', dependsOn: ['S1'], allowedPaths: ['src/store/'], allowedData: ['synthetic-documents'], checkIds: ['CHK-tenant-denial'] }),
      slice('S3', { title: 'Citation endpoint', goal: 'Read-only endpoint returning an excerpt and its citation.', dependsOn: ['S1', 'S2'], acceptanceIds: ['AC-3'], allowedPaths: ['src/api/'], allowedData: ['synthetic-documents'], checkIds: ['CHK-citation'] }),
      slice('S4', { title: 'Answer UI', goal: 'Screen showing the answer, its citation and the denied empty state.', dependsOn: ['S3'], acceptanceIds: ['AC-4'], allowedPaths: ['src/ui/'], checkIds: ['CHK-answer-ui'] }),
    ],
    approval: null,
  };
  if (!opts.gateSlice) return map;
  return {
    ...map,
    acceptance: [...map.acceptance, acceptance('AC-5', 'A well-formed session token is accepted and anything else is rejected.', ['CHK-session'])],
    slices: [...map.slices, slice('S5', {
      title: 'Session tokens', goal: 'Accept well-formed session tokens and reject everything else.',
      acceptanceIds: ['AC-5'], allowedPaths: ['src/auth/'], checkIds: ['CHK-session'],
    })],
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=arcFactory demo', '-c', 'user.email=demo@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function put(root: string, rel: string, text: string): void {
  const p = join(root, ...rel.split('/'));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

/** Generate the fictional repo at `root` (an existing or new empty directory): base commit, approved map, owner-configured checks. */
export async function createDemoRepo(root: string, opts: DemoRepoOptions = {}): Promise<DemoRepo> {
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'arcFactory demo');
  git(root, 'config', 'user.email', 'demo@localhost');
  git(root, 'config', 'commit.gpgsign', 'false');

  put(root, 'README.md', README);
  put(root, 'src/data/fixtures.mjs', FIXTURES);
  put(root, 'checks/identity.mjs', IDENTITY_CHECK);
  put(root, 'checks/tenant-denial.mjs', TENANT_DENIAL_CHECK);
  put(root, 'checks/denial-search.mjs', DENIAL_SEARCH_CHECK);
  if (opts.gateSlice) put(root, 'checks/session.mjs', SESSION_CHECK);

  const policy = validatePolicy({
    projectId: DEMO_PROJECT_ID, arcstackVersion: PINNED_ARCSTACK, checks: demoChecks(opts),
    maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000, allowPush: false, allowDraftPr: false,
    exportDestinations: [PROOF_DIR], includeInPacket: [],
  });
  if (!policy.ok) throw new Error(`demo policy is invalid: ${policy.errors.join('; ')}`);
  put(root, '.arcfactory/project.json', `${JSON.stringify(policy.value, null, 2)}\n`);

  const approved = approveMap(proposedMap(opts), { approver: DEMO_OWNER, approvalId: 'demo-plan-approval-1', at: new Date().toISOString() });
  if (!approved.ok) throw new Error(`demo map could not be approved: ${approved.errors.join('; ')}`);
  const written = await writeMap(root, approved.value);
  if (!written.ok) throw new Error(`demo map could not be written: ${written.errors.join('; ')}`);

  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'demo base: synthetic private-document assistant');
  return { root, base: git(root, 'rev-parse', 'HEAD') };
}

/** As the CLI does when it loads a recipe: repo-relative export destinations become absolute paths. */
export function withExportDestination(policy: ProjectPolicy, repoRoot: string): ProjectPolicy {
  return { ...policy, exportDestinations: policy.exportDestinations.map((d) => join(repoRoot, ...d.split('/'))) };
}
