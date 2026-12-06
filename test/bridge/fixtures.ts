import type { Invocation } from '../../src/bridge/index.ts';

export const HEAD = 'a'.repeat(40);

export function invocation(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    invocationId: 'inv-1',
    job: 'build',
    size: 'feature',
    briefRef: { path: 'docs/brief.md', digest: 'd'.repeat(64) },
    role: 'maker',
    stage: 'build',
    allowedTools: ['Read', 'Edit'],
    allowedPaths: ['src/'],
    inputRevision: 'b'.repeat(40),
    policy: { allowRepoLog: false, allowPush: false, allowPr: false },
    pinnedArcstackVersion: 'arcstack-1.4.0',
    ...over,
  };
}

/** A well-formed result that echoes the given invocation. */
export function resultFor(inv: Invocation, over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    schemaVersion: 1,
    invocationId: inv.invocationId,
    arcstackVersion: inv.pinnedArcstackVersion,
    role: inv.role,
    stage: inv.stage,
    inputRevision: inv.inputRevision,
    status: 'ok',
    artifacts: [{ kind: 'diff', path: 'out/change.patch', digest: 'e'.repeat(64) }],
    contextId: 'ctx-' + inv.role,
  };
  if (inv.role === 'maker') base['candidateHead'] = HEAD;
  return { ...base, ...over };
}


