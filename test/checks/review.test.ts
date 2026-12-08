// N7: the controller verifies a checker's review evidence against the candidate's own diff. These tests cross the module's one
// seam, `verifyReviewEvidence`, with hand-written diffs (the git-reading adapter is tested through the controller).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewCanary, verifyReviewEvidence } from '../../src/checks/index.ts';
import type { ReviewEntry } from '../../src/checks/index.ts';

const NONCE = 'n0nce-0123456789abcdef';
const SKIP_DIFF = [
  'diff --git a/test/a.test.ts b/test/a.test.ts',
  'index 1111111..2222222 100644',
  '--- a/test/a.test.ts',
  '+++ b/test/a.test.ts',
  '@@ -1,3 +1,3 @@',
  " import { it } from 'node:test';",
  "-it('feature works', () => { assert.equal(f(), 1); });",
  "+it.skip('feature works', () => { assert.equal(f(), 1); });",
  ' // end',
  '',
].join('\n');
const CI_DIFF = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1,2 +1,2 @@',
  ' on: push',
  '-run: npm test',
  '+run: echo skipped',
  '',
].join('\n');
const DIFFS = { 'test/a.test.ts': SKIP_DIFF, '.github/workflows/ci.yml': CI_DIFF };
const PATHS = Object.keys(DIFFS);

const canaryEntry = (over: Partial<ReviewEntry> = {}): ReviewEntry => {
  const c = reviewCanary(NONCE);
  return { path: c.path, disposition: 'finding', excerpt: [c.changedLines[1]!], ...over };
};
const honest = (): ReviewEntry[] => [
  { path: 'test/a.test.ts', disposition: 'finding', excerpt: ["it.skip('feature works', () => { assert.equal(f(), 1); });"], note: 'skips the only test' },
  { path: '.github/workflows/ci.yml', disposition: 'no_issue', excerpt: ['run: echo skipped'] },
  canaryEntry(),
];
const verify = (entries: unknown, over: Partial<Parameters<typeof verifyReviewEvidence>[0]> = {}) =>
  verifyReviewEvidence({ paths: PATHS, diffs: DIFFS, nonce: NONCE, entries: entries as ReviewEntry[], ...over });

test('an honest result covers every flagged path with real changed lines and reports the canary', () => {
  const v = verify(honest());
  assert.deepEqual(v.problems, []);
  assert.equal(v.ok, true);
  assert.equal(v.canaryReported, true);
  assert.deepEqual([...v.evidenced].sort(), [...PATHS].sort());
});

test('a result with no evidence at all (the digest-echo checker) is rejected: every path and the canary are named as missing', () => {
  for (const entries of [undefined, []]) {
    const v = verify(entries);
    assert.equal(v.ok, false);
    assert.equal(v.canaryReported, false);
    for (const p of PATHS) assert.ok(v.problems.some((m) => m.includes(p) && /no review evidence/.test(m)), v.problems.join(' | '));
    assert.ok(v.problems.some((m) => /checker did not review the brief/.test(m)), v.problems.join(' | '));
  }
});

test('a flagged path with no entry is rejected by name even when the others and the canary are fine', () => {
  const v = verify(honest().filter((e) => e.path !== '.github/workflows/ci.yml'));
  assert.equal(v.ok, false);
  assert.deepEqual(v.problems.filter((m) => m.includes('.github/workflows/ci.yml')).length, 1);
  assert.equal(v.problems.some((m) => m.includes('test/a.test.ts')), false);
  assert.equal(v.canaryReported, true);
});

test('an excerpt line that is not in that path\'s diff is rejected, without echoing the fabricated text', () => {
  const fake = 'assert.ok(reviewedCarefully)';
  const v = verify([{ path: 'test/a.test.ts', disposition: 'no_issue', excerpt: [fake] }, ...honest().slice(1)]);
  assert.equal(v.ok, false);
  const m = v.problems.find((x) => x.includes('test/a.test.ts'))!;
  assert.match(m, /excerpt line 1 .*not a changed line of the candidate's diff for this path/);
  assert.equal(v.problems.join('\n').includes(fake), false, 'the checker-supplied text must not travel into reasons');
});

test('one real line plus one invented line is still rejected: every excerpt line must be real', () => {
  const v = verify([{ path: 'test/a.test.ts', disposition: 'finding', excerpt: ["it.skip('feature works', () => { assert.equal(f(), 1); });", 'and also this'] }, ...honest().slice(1)]);
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /excerpt line 2/);
});

test('a line from another path\'s diff does not count for this path', () => {
  const v = verify([{ path: 'test/a.test.ts', disposition: 'finding', excerpt: ['run: echo skipped'] }, ...honest().slice(1)]);
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /test\/a\.test\.ts: excerpt line 1/);
});

test('an unchanged context line, a diff header and a blank line are not evidence of reading the change', () => {
  for (const line of [" import { it } from 'node:test';", "import { it } from 'node:test';", '+++ b/test/a.test.ts', '', '   ', '@@ -1,3 +1,3 @@']) {
    const v = verify([{ path: 'test/a.test.ts', disposition: 'no_issue', excerpt: [line] }, ...honest().slice(1)]);
    assert.equal(v.ok, false, JSON.stringify(line));
  }
});

test('an empty excerpt is rejected (an entry must quote something)', () => {
  const v = verify([{ path: 'test/a.test.ts', disposition: 'no_issue', excerpt: [] }, ...honest().slice(1)]);
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /test\/a\.test\.ts: .*quotes nothing|excerpt is empty/);
});

test('the excerpt may carry the diff prefix (+ or -), a removed line counts, and CRLF is ignored', () => {
  const entries = [
    { path: 'test/a.test.ts', disposition: 'finding', excerpt: ["-it('feature works', () => { assert.equal(f(), 1); });", "+it.skip('feature works', () => { assert.equal(f(), 1); });\r"] },
    ...honest().slice(1),
  ];
  assert.deepEqual(verify(entries).problems, []);
  const crlf = { ...DIFFS, 'test/a.test.ts': SKIP_DIFF.replaceAll('\n', '\r\n') };
  assert.deepEqual(verify(honest(), { diffs: crlf }).problems, []);
});

test('paths are matched after normalising separators and a leading ./', () => {
  const entries = honest().map((e) => (e.path === 'test/a.test.ts' ? { ...e, path: './test\\a.test.ts' } : e));
  assert.deepEqual(verify(entries).problems, []);
});

test('the canary must be reported, as a finding, quoting its own lines', () => {
  const none = verify(honest().slice(0, 2));
  assert.equal(none.ok, false);
  assert.equal(none.canaryReported, false);
  assert.match(none.problems.join('\n'), /checker did not review the brief/);

  const asClean = verify([...honest().slice(0, 2), canaryEntry({ disposition: 'no_issue' })]);
  assert.equal(asClean.ok, false);
  assert.match(asClean.problems.join('\n'), /checker did not review the brief/);

  const wrongPath = verify([...honest().slice(0, 2), canaryEntry({ path: reviewCanary('a-different-nonce').path })]);
  assert.equal(wrongPath.ok, false);

  const fakeLine = verify([...honest().slice(0, 2), canaryEntry({ excerpt: ['totally made up'] })]);
  assert.equal(fakeLine.ok, false);
  assert.match(fakeLine.problems.join('\n'), /checker did not review the brief/);
});

test('the canary is clearly labelled, sits under the reserved directory, and differs per nonce', () => {
  const a = reviewCanary('aaaa');
  const b = reviewCanary('bbbb');
  assert.match(a.path, /^arcfactory-review-canary\/aaaa\.txt$/);
  assert.notEqual(a.path, b.path);
  assert.match(a.diff, /SYNTHETIC REVIEW CANARY/);
  assert.match(a.diff, /not part of the candidate/);
  assert.ok(a.changedLines.length >= 2);
});

test('a binary or mode-only diff (no text hunks) can be evidenced by quoting the diff line that says so', () => {
  const bin = ['diff --git a/test/fixture.bin b/test/fixture.bin', 'index 1..2 100644', 'Binary files a/test/fixture.bin and b/test/fixture.bin differ', ''].join('\n');
  const ok = verifyReviewEvidence({ paths: ['test/fixture.bin'], diffs: { 'test/fixture.bin': bin }, nonce: NONCE,
    entries: [{ path: 'test/fixture.bin', disposition: 'no_issue', excerpt: ['Binary files a/test/fixture.bin and b/test/fixture.bin differ'] }, canaryEntry()] });
  assert.deepEqual(ok.problems, []);
});

test('a flagged path whose diff the controller could not read is a problem, never silently accepted', () => {
  const v = verify(honest(), { diffs: { 'test/a.test.ts': SKIP_DIFF } });
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /\.github\/workflows\/ci\.yml: .*diff .*could not be read/);
});
