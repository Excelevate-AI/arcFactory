// N7: the demo's simulated checker reads its brief like an honest reviewer, so a guard-flagged demo candidate gets evidence the controller verifies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkerFinds, checkerPasses } from '../../src/demo/roles.ts';
import { reviewCanary, verifyReviewEvidence } from '../../src/checks/index.ts';
import type { Invocation } from '../../src/bridge/index.ts';
import { rmRetry } from '../rm-retry.ts';

const DIFF = ['diff --git a/test/x.test.ts b/test/x.test.ts', '--- a/test/x.test.ts', '+++ b/test/x.test.ts', '@@ -1 +1 @@', "-it('x', () => {});", "+it.skip('x', () => {});", ''].join('\n');

function invFor(guardFlags: unknown): { inv: Invocation; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-demo-roles-')));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'brief.json');
  writeFileSync(path, JSON.stringify(guardFlags === undefined ? { role: 'checker' } : { role: 'checker', guardFlags }));
  const inv = {
    schemaVersion: 1, invocationId: 'inv-1', job: 'build', size: 'feature', briefRef: { path, digest: 'd'.repeat(64) }, role: 'checker', stage: 'review',
    allowedTools: [], allowedPaths: [], inputRevision: 'b'.repeat(40), policy: { allowRepoLog: false, allowPush: false, allowPr: false }, pinnedArcstackVersion: 'arcstack-1.4.0',
  } as Invocation;
  return { inv, cleanup: () => rmRetry(dir) };
}

for (const [name, step] of [['checkerPasses', checkerPasses()], ['checkerFinds', checkerFinds()]] as const) {
  test(`${name}: for a flagged brief it echoes the digest and returns evidence the controller's verifier accepts, canary included`, () => {
    const nonce = 'c0ffee00c0ffee00c0ffee00c0ffee00';
    const canary = reviewCanary(nonce);
    const { inv, cleanup } = invFor({ reviewDigest: 'a'.repeat(64), reviewPaths: ['test/x.test.ts'], hunks: [{ path: 'test/x.test.ts', diff: DIFF }, { path: canary.path, diff: canary.diff }] });
    try {
      const r = step(inv) as { artifacts: Array<{ kind: string; digest: string }>; reviewEvidence?: unknown[] };
      assert.deepEqual(r.artifacts.filter((a) => a.kind === 'guard-review').map((a) => a.digest), ['a'.repeat(64)]);
      const v = verifyReviewEvidence({ paths: ['test/x.test.ts'], diffs: { 'test/x.test.ts': DIFF }, nonce, entries: r.reviewEvidence as never });
      assert.deepEqual(v.problems, []);
      assert.equal(v.canaryReported, true);
    } finally { cleanup(); }
  });

  test(`${name}: for an unflagged brief it adds no review evidence`, () => {
    const { inv, cleanup } = invFor(undefined);
    try {
      const r = step(inv) as Record<string, unknown>;
      assert.equal('reviewEvidence' in r, false);
      assert.equal((r['artifacts'] as Array<{ kind: string }>).some((a) => a.kind === 'guard-review'), false);
    } finally { cleanup(); }
  });
}
