// D7: a guard-flagged candidate is "independently reviewed" only when the checker was told what was flagged and acknowledged exactly that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { checkerPasses as demoCheckerPasses } from '../../src/demo/roles.ts';
import { REASONS } from '../../src/readiness/index.ts';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { briefOf, checkerReviews, git, makeProject, makerWrites, resultFor, reviewFields, roles } from './harness.ts';
import type { ReviewTamper } from './harness.ts';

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

test('the digest alone is only an acknowledgement: it is recorded, but without evidence the flagged candidate is not reviewable', async () => {
  for (const [name, digestFor, acknowledged] of [['exact', (d: string) => d, true], ['wrong', () => 'f'.repeat(64), false]] as const) {
    const checker = (inv: Parameters<typeof briefOf>[0]) => resultFor(inv, {
      contextId: 'chk-1', findings: [], artifacts: [{ kind: 'guard-review', path: 'review.md', digest: digestFor(briefOf(inv)['guardFlags'].reviewDigest) }],
    });
    const p = makeProject({ runner: roles({ maker: makerWrites(FILES), checker }).runner });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: `run-${name}` });
      assert.notEqual(out.label, 'ready_for_owner_review', name);
      assert.equal(out.checkerResult?.guardReview?.acknowledged, acknowledged, name);
      assert.equal(out.checkerResult?.guardReview?.evidenceVerified, false, name);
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

// ---- N7: evidence-bearing review, the review canary and honest labels ---------------------------------------------------------

const TWO_FLAGGED = { 'src/feature/done.txt': 'done\n', 'test/feature/a.test.ts': "it.skip('feature works', () => {});\n", 'test/feature/b.test.ts': "it('b works', () => { assert.equal(b(), 2); });\n" };
const CANARY_DIR = 'arcfactory-review-canary';

async function runWith(files: Record<string, string>, checker: (inv: any) => unknown, runId = 'run-1') {
  const p = makeProject({ runner: roles({ maker: makerWrites(files), checker }).runner });
  try {
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId });
    return { out, p };
  } catch (e) { p.cleanup(); throw e; }
}

test('an honest checker, which reads the hunks and the canary in its brief and quotes them, makes the flagged candidate ready', async () => {
  const { out, p } = await runWith(TWO_FLAGGED, checkerReviews());
  try {
    assert.equal(out.label, 'ready_for_owner_review', out.readiness.reasons.join(' / '));
    assert.deepEqual(out.checkerResult?.guardReview, {
      acknowledged: true, evidenceVerified: true, canaryReported: true, paths: ['test/feature/a.test.ts', 'test/feature/b.test.ts'], problems: [],
    });
  } finally { p.cleanup(); }
});

test('the checker brief carries the real diff of every flagged path and one labelled canary hunk, in the brief file only', async () => {
  let brief: Record<string, any> = {};
  const { out, p } = await runWith(TWO_FLAGGED, (inv: Parameters<typeof briefOf>[0]) => { brief = briefOf(inv); return checkerReviews()(inv); });
  try {
    const hunks = brief['guardFlags'].hunks as Array<{ path: string; diff: string }>;
    const real = hunks.filter((h) => !h.path.startsWith(`${CANARY_DIR}/`));
    assert.deepEqual(real.map((h) => h.path).sort(), ['test/feature/a.test.ts', 'test/feature/b.test.ts']);
    assert.match(real.find((h) => h.path === 'test/feature/a.test.ts')!.diff, /\+it\.skip\('feature works'/);
    const canary = hunks.filter((h) => h.path.startsWith(`${CANARY_DIR}/`));
    assert.equal(canary.length, 1);
    assert.match(canary[0]!.diff, /SYNTHETIC REVIEW CANARY/);
    assert.deepEqual(brief['guardFlags'].reviewPaths, ['test/feature/a.test.ts', 'test/feature/b.test.ts']);
    assert.ok(out.candidate);
  } finally { p.cleanup(); }
});

const REJECTED: Array<[string, ReviewTamper, RegExp]> = [
  ['lazy: echoes only the digest', { noEvidence: true }, /test\/feature\/a\.test\.ts: no review evidence/],
  ['fabricated excerpt', { fabricate: 'test/feature/a.test.ts' }, /test\/feature\/a\.test\.ts: excerpt line 1 is not a changed line/],
  ['omits one flagged path', { dropPath: 'test/feature/b.test.ts' }, /test\/feature\/b\.test\.ts: no review evidence/],
  ['omits the canary', { dropCanary: true }, /checker did not review the brief/],
  ['reports the canary as clean', { canaryAsClean: true }, /checker did not review the brief/],
];
for (const [name, tamper, reason] of REJECTED) {
  test(`a checker that ${name} is rejected: the slice stays not ready with a precise reason`, async () => {
    const { out, p } = await runWith(TWO_FLAGGED, checkerReviews(tamper));
    try {
      assert.notEqual(out.label, 'ready_for_owner_review');
      const reasons = out.readiness.reasons.join('\n');
      assert.ok(out.readiness.reasons.includes(REASONS.GUARD_UNREVIEWED), reasons);
      assert.match(reasons, reason);
      assert.equal(out.checkerResult?.guardReview?.evidenceVerified === true && out.checkerResult.guardReview.canaryReported, false);
      assert.deepEqual(out.checkerResult?.guardReview?.problems.length ? 'has problems' : 'none', 'has problems');
      assert.equal(out.checkerResult?.verdict, 'pass', 'the checker verdict itself is unchanged; the review evidence is what is rejected');
    } finally { p.cleanup(); }
  });
}

test('evidence without the digest acknowledgement is not enough either', async () => {
  const { out, p } = await runWith(TWO_FLAGGED, checkerReviews({ digest: 'none' }));
  try {
    assert.notEqual(out.label, 'ready_for_owner_review');
    assert.equal(out.checkerResult?.guardReview?.acknowledged, false);
    assert.equal(out.checkerResult?.guardReview?.evidenceVerified, true);
  } finally { p.cleanup(); }
});

test('a weakened test in an unguarded path is flagged too, and the checker must evidence that path', async () => {
  const files = { 'src/feature/done.txt': 'done\n', 'src/feature/x.ts': "it.skip('x', () => {});\n" };
  for (const [name, tamper, ready] of [['honest', {}, true], ['lazy', { noEvidence: true }, false]] as const) {
    const { out, p } = await runWith(files, checkerReviews(tamper), `run-${name}`);
    try {
      assert.equal(out.guard.flagged, true);
      assert.deepEqual(out.guard.paths, [], 'no guard path: only the weakened-test scan flagged it');
      assert.equal(out.label === 'ready_for_owner_review', ready, `${name}: ${out.readiness.reasons.join(' / ')}`);
      if (ready) assert.deepEqual(out.checkerResult?.guardReview?.paths, ['src/feature/x.ts']);
    } finally { p.cleanup(); }
  }
});

test('the canary exists nowhere but the checker brief: not in the candidate, the repository, the checker view, receipts or any packet', async () => {
  let brief: Record<string, any> = {};
  let viewHadCanary = true;
  const checker = (inv: Parameters<typeof briefOf>[0]) => {
    brief = briefOf(inv);
    viewHadCanary = existsSync(join(brief['workspaceDir'], CANARY_DIR));
    return checkerReviews()(inv);
  };
  const { out, p } = await runWith(TWO_FLAGGED, checker);
  try {
    const nonce = /arcfactory-review-canary\/([^"]+)\.txt/.exec(JSON.stringify(brief))![1]!;
    assert.equal(out.label, 'ready_for_owner_review', out.readiness.reasons.join(' / '));
    assert.equal(viewHadCanary, false, 'the checker reads the committed candidate, which has no canary directory');
    assert.deepEqual(out.candidate!.changedPaths, ['src/feature/done.txt', 'test/feature/a.test.ts', 'test/feature/b.test.ts']);
    assert.equal(git(p.repo.root, 'ls-tree', '-r', '--name-only', out.candidate!.head).includes(CANARY_DIR), false);
    assert.equal(git(p.repo.root, 'status', '--porcelain').includes(CANARY_DIR), false);
    assert.equal(git(p.repo.root, 'log', '--all', '--format=%H', '--', CANARY_DIR), '');
    assert.equal(JSON.stringify(out.receipts).includes(nonce), false);
    const packetDir = out.packet!.dir;
    for (const f of readdirSync(packetDir)) {
      const text = readFileSync(join(packetDir, f), 'utf8');
      assert.equal(text.includes(CANARY_DIR) || text.includes(nonce), false, `${f} must not mention the canary path or nonce`);
    }
    // The nonce is recorded privately in the run log, and only there (besides the brief).
    const events = p.store.readRun('run-1');
    assert.ok(events.ok);
    const note = events.ok ? events.value.find((e) => e.type === 'note' && e.data['kind'] === 'review.canary') : undefined;
    assert.equal(note?.data['nonce'], nonce);
  } finally { p.cleanup(); }
});

test('the canary nonce is random per run: two runs of the same slice use different canary paths', async () => {
  const seen: string[] = [];
  for (const id of ['run-a', 'run-b', 'run-c']) {
    const { p } = await runWith(TWO_FLAGGED, (inv: Parameters<typeof briefOf>[0]) => { seen.push(/arcfactory-review-canary\/([^"]+)\.txt/.exec(JSON.stringify(briefOf(inv)))![1]!); return checkerReviews()(inv); }, id);
    p.cleanup();
  }
  assert.equal(new Set(seen).size, 3, seen.join(','));
  for (const n of seen) assert.match(n, /^[0-9a-f]{32}$/);
});

test('an unflagged slice is unchanged: no canary in the brief, no guard review recorded, no canary note, still ready', async () => {
  let briefText = '';
  const { out, p } = await runWith({ 'src/feature/done.txt': 'done\n' }, (inv: Parameters<typeof briefOf>[0]) => { briefText = readFileSync(inv.briefRef.path, 'utf8'); return checkerReviews()(inv); });
  try {
    assert.equal(out.label, 'ready_for_owner_review');
    assert.equal(briefText.includes(CANARY_DIR), false);
    assert.equal(out.checkerResult?.guardReview, undefined);
    const events = p.store.readRun('run-1');
    assert.equal(events.ok && events.value.some((e) => e.type === 'note' && e.data['kind'] === 'review.canary'), false);
    assert.deepEqual(reviewFields({}), { artifacts: [], reviewEvidence: [] }, 'the helper itself sends nothing for a brief without guardFlags');
  } finally { p.cleanup(); }
});

test('labels are honest: the readiness reason and the brief call the digest an acknowledgement, the evidence and canary the proof of reading, and the human gate the control', async () => {
  assert.match(REASONS.GUARD_UNREVIEWED, /acknowledg|evidence/i);
  assert.doesNotMatch(REASONS.GUARD_UNREVIEWED, /independently reviewed/i);
  assert.match(REASONS.GUARD_UNREVIEWED, /advisory|owner/i);
  let brief: Record<string, any> = {};
  const { p } = await runWith(TWO_FLAGGED, (inv: Parameters<typeof briefOf>[0]) => { brief = briefOf(inv); return checkerReviews()(inv); });
  try {
    const text = String(brief['guardFlags'].acknowledge);
    assert.match(text, /acknowledg/i);
    assert.match(text, /not .*(proof|evidence) of review|only an acknowledg/i);
    assert.match(text, /security_review/);
    assert.match(text, /advisory/);
  } finally { p.cleanup(); }
});

test('the controller records the verdict on the run log: checker.result carries guardReview, so a resumed run keeps the verified outcome', async () => {
  const { out, p } = await runWith(TWO_FLAGGED, checkerReviews({ dropPath: 'test/feature/b.test.ts' }));
  try {
    const events = p.store.readRun('run-1');
    const ev = events.ok ? events.value.filter((e) => e.type === 'checker.result').at(-1) : undefined;
    const gr = ev?.data['guardReview'] as { evidenceVerified: boolean; problems: string[] } | undefined;
    assert.equal(gr?.evidenceVerified, false);
    assert.match(gr?.problems.join('\n') ?? '', /test\/feature\/b\.test\.ts: no review evidence/);
    assert.notEqual(out.label, 'ready_for_owner_review');
  } finally { p.cleanup(); }
});

test('the proof packet of a flagged candidate says what the guard review is and is not, and never calls the digest a review', async () => {
  for (const [name, tamper] of [['verified', {}], ['rejected', { noEvidence: true }]] as const) {
    const { out, p } = await runWith(TWO_FLAGGED, checkerReviews(tamper), `run-${name}`);
    try {
      const md = readFileSync(join(out.packet!.dir, 'proof-packet.md'), 'utf8');
      const js = JSON.parse(readFileSync(join(out.packet!.dir, 'proof-packet.json'), 'utf8')) as { knownGaps: string[] };
      const gap = js.knownGaps.find((g) => /guard review/i.test(g));
      assert.ok(gap, `${name}: a flagged candidate's packet carries a guard-review line: ${js.knownGaps.join(' | ')}`);
      assert.match(gap!, /test\/feature\/a\.test\.ts/);
      assert.match(gap!, /advisory/);
      assert.match(gap!, /digest.*acknowledg/i);
      assert.match(gap!, /security_review/);
      assert.match(gap!, name === 'verified' ? /excerpts verified against the candidate's diff.*canary reported/i : /NOT verified/);
      assert.doesNotMatch(md, /independently reviewed/i);
    } finally { p.cleanup(); }
  }
});

test('a packet of an unflagged candidate has no guard-review line', async () => {
  const { out, p } = await runWith({ 'src/feature/done.txt': 'done\n' }, checkerReviews());
  try {
    const js = JSON.parse(readFileSync(join(out.packet!.dir, 'proof-packet.json'), 'utf8')) as { knownGaps: string[] };
    assert.equal(js.knownGaps.some((g) => /guard review/i.test(g)), false);
  } finally { p.cleanup(); }
});

test('the demo\'s simulated checker (src/demo/roles.ts) reviews its brief, so a flagged candidate it checks is accepted by the real verifier', async () => {
  const { out, p } = await runWith(TWO_FLAGGED, demoCheckerPasses());
  try {
    assert.equal(out.label, 'ready_for_owner_review', out.readiness.reasons.join(' / '));
    assert.equal(out.checkerResult?.guardReview?.canaryReported, true);
  } finally { p.cleanup(); }
});

test('a very large flagged diff is truncated in the brief (and marked so), but evidence is verified against the full diff', async () => {
  const big = Array.from({ length: 3000 }, (_, i) => `it('case ${i}', () => { assert.equal(${i}, ${i}); });`).join('\n') + '\n// the tail line only the full diff has\n';
  let brief: Record<string, any> = {};
  const checker = (inv: Parameters<typeof briefOf>[0]) => {
    brief = briefOf(inv);
    const r = checkerReviews()(inv) as Record<string, any>;
    r['reviewEvidence'] = r['reviewEvidence'].map((e: any) => (e.path === 'test/feature/big.test.ts' ? { ...e, excerpt: ['// the tail line only the full diff has'] } : e));
    return r;
  };
  const { out, p } = await runWith({ 'src/feature/done.txt': 'done\n', 'test/feature/big.test.ts': big }, checker);
  try {
    const h = (brief['guardFlags'].hunks as Array<{ path: string; diff: string; truncated?: boolean }>).find((x) => x.path === 'test/feature/big.test.ts')!;
    assert.equal(h.truncated, true);
    assert.ok(h.diff.length <= 32 * 1024);
    assert.equal(h.diff.includes('the tail line only the full diff has'), false);
    assert.equal(out.label, 'ready_for_owner_review', out.readiness.reasons.join(' / '));
  } finally { p.cleanup(); }
});
