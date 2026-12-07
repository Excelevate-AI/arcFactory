// D7: a guard-flagged candidate is "independently reviewed" only when the checker was told what was flagged and acknowledged exactly that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { REASONS } from '../../src/readiness/index.ts';
import { briefOf, makeProject, makerWrites, resultFor, roles } from './harness.ts';

const FILES = { 'src/feature/done.txt': 'done\n', 'test/feature/a.test.ts': "it.skip('feature works', () => {});\n" };

test('the checker brief carries the flagged paths and weakened-test findings; a checker that does not acknowledge them leaves the slice not ready', async () => {
  let brief: Record<string, any> = {};
  const checker = (inv: Parameters<typeof briefOf>[0]) => { brief = briefOf(inv); return resultFor(inv, { contextId: 'chk-1', findings: [] }); };
  const p = makeProject({ runner: roles({ maker: makerWrites(FILES), checker }).runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.deepEqual(brief['guardFlags'].paths, ['test/feature/a.test.ts']);
    assert.ok((brief['guardFlags'].weakened as string[]).some((w) => /added skip\/only/.test(w)));
    assert.match(brief['guardFlags'].reviewDigest, /^[0-9a-f]{64}$/);
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.ok(out.readiness.reasons.includes(REASONS.GUARD_UNREVIEWED), out.readiness.reasons.join(' / '));
    assert.equal(out.checkerResult?.guardReviewDigest, undefined);
  } finally { p.cleanup(); }
});

test('a checker that echoes the guard-review digest as an artifact makes the flagged candidate reviewable; the wrong digest does not', async () => {
  for (const [name, digestFor, ready] of [['exact', (d: string) => d, true], ['wrong', () => 'f'.repeat(64), false]] as const) {
    const checker = (inv: Parameters<typeof briefOf>[0]) => resultFor(inv, {
      contextId: 'chk-1', findings: [], artifacts: [{ kind: 'guard-review', path: 'review.md', digest: digestFor(briefOf(inv)['guardFlags'].reviewDigest) }],
    });
    const p = makeProject({ runner: roles({ maker: makerWrites(FILES), checker }).runner });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: `run-${name}` });
      assert.equal(out.label === 'ready_for_owner_review', ready, `${name}: ${out.readiness.reasons.join(' / ')}`);
    } finally { p.cleanup(); }
  }
});

test('an unflagged candidate needs no acknowledgement and its brief has no guardFlags', async () => {
  let brief: Record<string, any> = {};
  const checker = (inv: Parameters<typeof briefOf>[0]) => { brief = briefOf(inv); return resultFor(inv, { contextId: 'chk-1', findings: [] }); };
  const p = makeProject({ runner: roles({ maker: makerWrites({ 'src/feature/done.txt': 'done\n' }), checker }).runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review');
    assert.equal('guardFlags' in brief, false);
  } finally { p.cleanup(); }
});
