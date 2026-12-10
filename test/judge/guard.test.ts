import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { buildPack, gatherInputs, PACK_ROLES } from '../../src/pack/index.ts';
import { buildIndex, serializeIndex } from '../../src/lens/build.ts';
import { gatherJudgeSuite, suiteDir, writeSuite } from '../../src/judge/index.ts';
import { judgeSuiteApprovalPayload, readApprovalLedger } from '../../src/policy/index.ts';
import { guardChanges } from '../../src/checks/index.ts';
import type { CheckDefinition } from '../../src/domain/types.ts';
import { baseMap, basePolicy, baseSlice, briefOf, checkerPasses, GOOD_FILES, makeProject, nodeCheck, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { cleanupTemp } from './helpers.ts';
import { suiteOf } from './fake-room.ts';

after(cleanupTemp);

const CANARY = 'ARCF-HIDDEN-CANARY-9b1d77';
const HIDDEN: CheckDefinition = { id: 'hidden', kind: 'judge', command: 'arcfactory:judge', args: [], timeoutMs: 5000, required: true, judge: { suiteId: 's1' } };
const sign = (p: unknown): string => `mac:${JSON.stringify(p)}`;

/** Every file under `dir` (not following links), as [relative path, text]. */
function walk(dir: string, rel = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const name of readdirSync(join(dir, rel))) {
    if (name === '.git') continue;
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, r));
    if (st.isDirectory()) out.push(...walk(dir, r));
    else if (st.isFile()) out.push([r, readFileSync(join(dir, r), 'utf8')]);
  }
  return out;
}

describe('a maker can neither see nor alter the hidden suite', () => {
  test('the suite lives under the private state directory, never in the repository or a maker workspace, and nothing a maker is given holds its content', async () => {
    const seen: { workspaceHits: string[]; briefHit: boolean; briefs: string[] } = { workspaceHits: [], briefHit: false, briefs: [] };
    const r = roles({
      maker: (inv) => {
        const brief = briefOf(inv);
        const dir = brief['workspaceDir'] as string;
        seen.briefs.push(JSON.stringify(brief));
        if (JSON.stringify(brief).includes(CANARY)) seen.briefHit = true;
        for (const [rel, text] of walk(dir)) if (text.includes(CANARY)) seen.workspaceHits.push(rel);
        // delegate to the normal maker
        return makerWrites(GOOD_FILES)(inv);
      },
      checker: checkerPasses(),
    });
    const p = makeProject({
      runner: r.runner, policy: basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), HIDDEN], maxAttempts: 1 }),
      map: baseMap({ acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: ['unit', 'hidden'] }], slices: [baseSlice({ checkIds: ['unit', 'hidden'] })] }),
    });
    try {
      const suite = suiteOf([{ id: 't1', requirement: 'FR-1', content: `// ${CANARY}\nmodule.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n` }]);
      assert.ok(writeSuite(p.stateDir, suite).ok);
      const dir = suiteDir(p.stateDir, 's1');
      assert.ok(relative(p.stateDir, dir).split(/[\\/]/)[0] === 'judge' && !relative(p.stateDir, dir).startsWith('..'), 'under the private state dir');
      assert.ok(relative(p.repo.root, dir).startsWith('..'), 'not inside the repository');
      const ledger = readApprovalLedger([{ seq: 1, ts: 't', type: 'judge.suite.approved', runId: 'judge', data: { projectId: 'proj-ctl', suiteId: 's1', suiteDigest: suite.manifest.digest, approver: 'richard', approvalId: 'a', at: 't', approvalMac: sign(judgeSuiteApprovalPayload({ projectId: 'proj-ctl', suiteId: 's1', suiteDigest: suite.manifest.digest, approver: 'richard', approvalId: 'a', at: 't' })) } }], (_a, mac, s) => mac === sign(s));
      const evidence = gatherJudgeSuite({ stateDir: p.stateDir, projectId: 'proj-ctl', suiteId: 's1', ledger });
      assert.equal(evidence.state, 'approved');
      const judge = { name: 'fake', imageId: async () => `sha256:${'1'.repeat(64)}`, judge: async (head: string, s: typeof suite) => ({ verdict: 'pass' as const, reasonCode: null, reason: '', candidateHead: head, suiteDigest: s.manifest.digest, imageId: `sha256:${'1'.repeat(64)}`, requirements: ['FR-1'], unmet: [], durationMs: 1 }) };
      const out = await runSlice(p.deps({ judge, judgeSuites: { s1: evidence } }), { sliceId: 'S1', runId: 'run-1' });
      assert.equal(out.receipts.find((x) => x.checkId === 'hidden')?.state, 'pass');
      assert.deepEqual(seen.workspaceHits, [], 'the maker workspace never holds the suite');
      assert.equal(seen.briefHit, false, 'the maker brief never holds the suite');
      // The repository itself, and the worktrees of every attempt, are free of it.
      assert.deepEqual(walk(p.repo.root).filter(([, t]) => t.includes(CANARY)).map(([f]) => f), []);
      // The packet that is staged for export has no test content.
      for (const [f, text] of walk(out.packet!.dir)) assert.ok(!text.includes(CANARY), `packet file ${f}`);
    } finally { p.cleanup(); }
  });

  test('a maker-visible pack for every role lists the judge check without a runnable command, and holds no suite content', () => {
    const map = baseMap({ acceptance: [{ id: 'AC-1', text: 'done', checkIds: ['unit', 'hidden'] }], slices: [baseSlice({ checkIds: ['unit', 'hidden'] })] });
    const policy = basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), HIDDEN] });
    for (const role of PACK_ROLES) {
      const g = gatherInputs({ map, policy, events: [], sliceId: 'S1', role, ...(role === 'checker' ? { candidate: { base: 'a'.repeat(40), head: 'b'.repeat(40), changedPaths: [] }, guard: { flagged: false, paths: [], weakened: [], reviewPaths: [] } } : {}), ...(role === 'repair' ? { repair: { previousAttempt: 1, previousHead: 'b'.repeat(40), findings: [], previousReceipts: [] } } : {}) });
      assert.ok(g.ok, role);
      const pack = buildPack(g.value, { role, bytes: 65536 });
      assert.ok(pack.ok, role);
      const text = pack.ok ? pack.value.text : '';
      assert.ok(!text.includes(CANARY));
      assert.ok(text.includes('hidden: judge'), 'the check is listed');
      assert.ok(text.includes('held by the owner outside the repository'), 'with where its tests are');
      assert.ok(!text.includes('arcfactory:judge'), 'no fake command a maker could try to run');
    }
  });

  test('a code lens of a maker workspace cannot contain a suite that is not in it', async () => {
    const p = makeProject();
    try {
      assert.ok(writeSuite(p.stateDir, suiteOf([{ id: 't1', requirement: 'FR-1', content: `// ${CANARY}\nmodule.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n` }])).ok);
      const lens = serializeIndex(buildIndex(p.repo.root).index);
      assert.ok(!lens.includes(CANARY));
      assert.ok(!lens.includes('judge/suites'));
    } finally { p.cleanup(); }
  });

  test('a maker that edits the recipe to drop or retarget the judge check is flagged by the guard (.arcfactory is guarded)', () => {
    const flagged = guardChanges(['.arcfactory/project.json'], [nodeCheck('unit', UNIT_SCRIPT), HIDDEN]);
    assert.equal(flagged.flagged, true);
    assert.deepEqual(flagged.paths, ['.arcfactory/project.json']);
  });

  test('a maker that edits the recipe (to drop or retarget the judge check) is stopped by the slice scope before any check can be weakened', async () => {
    const r = roles({
      maker: (inv) => makerWritesJudgeless(inv),
      checker: checkerPasses(),
    });
    function makerWritesJudgeless(inv: Parameters<typeof briefOf>[0]) {
      return makerWrites({ ...GOOD_FILES, '.arcfactory/project.json': JSON.stringify({ projectId: 'proj-ctl', arcstackVersion: '1.0.0', checks: [] }) })(inv);
    }
    const p = makeProject({
      runner: r.runner, policy: basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), HIDDEN], maxAttempts: 1 }),
      map: baseMap({ acceptance: [{ id: 'AC-1', text: 'done', checkIds: ['unit', 'hidden'] }], slices: [baseSlice({ checkIds: ['unit', 'hidden'] })] }),
    });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
      // The slice scope stops it before any check: a candidate that touches the recipe is outside every slice's allowed paths.
      assert.equal(out.label, 'blocked');
      assert.match(out.reasons.join(' | '), /outside the slice scope: \.arcfactory\/project\.json/);
      assert.notEqual(out.readiness.state, 'ready_for_owner_review');
    } finally { p.cleanup(); }
  });
});

import { makerWrites } from '../controller/harness.ts';
