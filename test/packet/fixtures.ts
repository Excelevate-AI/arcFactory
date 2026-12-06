import type {
  Candidate, CheckReceipt, CheckerResult, ProjectMap, ProjectPolicy, Slice,
} from '../../src/domain/types.ts';
import type { BuildPacketInput, SourceRef } from '../../src/packet/index.ts';

export const BASE = 'a'.repeat(40);
export const HEAD = '1234567' + 'b'.repeat(33);
export const T0 = '2026-12-06T10:00:00.000Z';
export const T1 = '2026-12-06T10:05:00.000Z';

export const SECRETS = {
  aws: 'AKIAIOSFODNN7EXAMPLE',
  github: 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
  sk: 'sk-proj-Zx9Qw8Er7Ty6Ui5Op4As3Df2',
  bearer: 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop',
  password: 'hunter2hunter2',
  pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\nZm9vYmFy\n-----END RSA PRIVATE KEY-----',
};

export const slice: Slice = {
  id: 'S1', title: 'Citation endpoint', goal: 'Return citations for permitted documents only',
  dependsOn: [], acceptanceIds: ['AC-1', 'AC-2'], allowedPaths: ['src/'], allowedData: ['fixtures/docs'],
  checkIds: ['unit', 'lint'], owner: 'richard',
};

export const map: ProjectMap = {
  projectId: 'proj-alpha', revision: 3, job: 'build', size: 'feature',
  outcome: 'Teams can read citations for documents they are permitted to see',
  constraints: ['no production access'],
  trustBoundaries: ['tenant boundary: team A cannot read team B documents'],
  acceptance: [
    { id: 'AC-1', text: 'A permitted user receives the excerpt', checkIds: ['unit'] },
    { id: 'AC-2', text: 'A user from another team receives no excerpt', checkIds: ['unit', 'lint'] },
    { id: 'AC-9', text: 'Belongs to another slice', checkIds: ['e2e'] },
  ],
  slices: [slice],
  approval: { approvalId: 'ap-1', approver: 'richard', planRevision: 3, at: T0 },
};

export const policy: ProjectPolicy = {
  projectId: 'proj-alpha', arcstackVersion: '1.0.0',
  checks: [
    { id: 'unit', kind: 'test', command: 'node', args: ['--test'], timeoutMs: 60000, required: true },
    { id: 'lint', kind: 'lint', command: 'node', args: ['lint.js'], timeoutMs: 60000, required: true },
  ],
  maxAttempts: 3, maxRepeatedFindings: 2, sliceWallClockMs: 3600000,
  allowPush: false, allowDraftPr: false, exportDestinations: [], includeInPacket: [],
};

export const candidate: Candidate = {
  sliceId: 'S1', attempt: 1, base: BASE, head: HEAD, changedPaths: ['src/cite.ts', 'src/cite.test.ts'], capturedAt: T0,
};

export function receipt(id: string, checkId: string, over: Partial<CheckReceipt> = {}): CheckReceipt {
  return {
    id, checkId, definitionDigest: 'd'.repeat(64), candidateHead: HEAD, state: 'pass', exitCode: 0,
    durationMs: 1200, environment: { platform: 'linux', node: 'v22.18.0', cwd: '/home/richard/private/worktree' },
    startedAt: T0, outputDigest: 'e'.repeat(64), outputExcerpt: 'ok 12 tests', ...over,
  };
}

export const checkerResult: CheckerResult = {
  candidateHead: HEAD, contextId: 'ctx-checker-1', verdict: 'pass', findings: [],
};

export const sources: SourceRef[] = [
  { kind: 'map', ref: 'docs/arcfactory/map.json', checkedAt: T1 },
  { kind: 'git', ref: HEAD, checkedAt: T1 },
  { kind: 'receipt', ref: 'receipts/r-unit.json', checkedAt: T1 },
  { kind: 'receipt', ref: 'r-lint', checkedAt: T1 },
  { kind: 'checker', ref: 'checker/ctx-checker-1.json', checkedAt: T1 },
];

export function readyInput(over: Partial<BuildPacketInput> = {}): BuildPacketInput {
  return {
    map, slice, policy, candidate,
    receipts: [receipt('r-unit', 'unit'), receipt('r-lint', 'lint', { startedAt: T1 })],
    checkerResult,
    readiness: { state: 'ready_for_owner_review', reasons: [] },
    pendingApprovals: [{ action: 'open_draft_pr', target: 'origin/feature-s1' }],
    knownGaps: ['No load test was run'],
    generatedAt: T1, sources,
    reproduction: ['node --test', 'node lint.js'],
    ...over,
  };
}
