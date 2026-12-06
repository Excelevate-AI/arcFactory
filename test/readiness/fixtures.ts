import type {
  Candidate, CheckDefinition, CheckReceipt, CheckerResult, ProjectMap, ProjectPolicy, Slice,
} from '../../src/domain/types.ts';
import { digestOf } from '../../src/domain/digest.ts';
import type { ReadinessInput } from '../../src/readiness/index.ts';

export const HEAD = 'a'.repeat(40);
export const OLD_HEAD = 'b'.repeat(40);
export const BASE = 'c'.repeat(40);
export const NOW = '2026-01-01T12:00:00.000Z';

export function checkDef(id: string, over: Partial<CheckDefinition> = {}): CheckDefinition {
  return { id, kind: 'test', command: 'npm', args: ['test'], timeoutMs: 60000, required: true, ...over };
}

export function receipt(def: CheckDefinition, over: Partial<CheckReceipt> = {}): CheckReceipt {
  return {
    id: `r-${def.id}`, checkId: def.id, definitionDigest: digestOf(def), candidateHead: HEAD,
    state: 'pass', exitCode: 0, durationMs: 10,
    environment: { platform: 'linux', node: '22', cwd: '/w' },
    startedAt: '2026-01-01T11:00:00.000Z', outputDigest: 'd', outputExcerpt: '', ...over,
  };
}

export function checkerPass(over: Partial<CheckerResult> = {}): CheckerResult {
  return { candidateHead: HEAD, contextId: 'checker-ctx-1', verdict: 'pass', findings: [], ...over };
}

export const unitCheck = checkDef('unit');
export const lintCheck = checkDef('lint', { kind: 'lint' });

export const slice: Slice = {
  id: 'S1', title: 't', goal: 'g', dependsOn: [], acceptanceIds: ['AC-1', 'AC-2'],
  allowedPaths: ['src/'], allowedData: [], checkIds: ['unit', 'lint'], owner: 'richard',
};

export const map: ProjectMap = {
  projectId: 'p', revision: 3, job: 'build', size: 'feature', outcome: 'o', constraints: [],
  trustBoundaries: [],
  acceptance: [
    { id: 'AC-1', text: 'a1', checkIds: ['unit'] },
    { id: 'AC-2', text: 'a2', checkIds: ['lint'] },
  ],
  slices: [slice],
  approval: null,
};

export const policy: ProjectPolicy = {
  projectId: 'p', arcstackVersion: '1', checks: [unitCheck, lintCheck], maxAttempts: 3,
  maxRepeatedFindings: 2, sliceWallClockMs: 3_600_000, allowPush: false, allowDraftPr: false,
  exportDestinations: [], includeInPacket: [],
};

export const candidate: Candidate = {
  sliceId: 'S1', attempt: 1, base: BASE, head: HEAD, changedPaths: ['src/a.ts'], capturedAt: NOW,
};

/** A fully green input: ready_for_owner_review unless a test breaks one condition. */
export function greenInput(over: Partial<ReadinessInput> = {}): ReadinessInput {
  return {
    slice, map, policy, candidate, currentHead: HEAD,
    receipts: [receipt(unitCheck), receipt(lintCheck)],
    checkerResult: checkerPass(), makerContextIds: ['maker-ctx-1'],
    guardFlagged: false, guardReviewed: false, scopeViolations: [], openGates: [], now: NOW, ...over,
  };
}
