import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fiveLineReport } from '../../src/packet/index.ts';
import { candidate, checkerResult, readyInput, receipt, SECRETS } from './fixtures.ts';

const base = () => {
  const i = readyInput();
  return {
    slice: i.slice, candidate: i.candidate, receipts: i.receipts, checkerResult: i.checkerResult,
    readiness: i.readiness, pendingApprovals: i.pendingApprovals, assumptions: ['Synthetic documents stand in for client data'],
  };
};

test('a ready run yields exactly five labelled lines with exact candidate references', () => {
  assert.deepEqual(fiveLineReport(base()), [
    'Change: S1 "Citation endpoint" candidate 1234567 on base aaaaaaa, 2 files changed.',
    'Evidence: executed 2 of 2 checks on 1234567: pass 2, fail 0, blocked 0; planned, not yet run: none; checker: pass.',
    'Waiting decision: open_draft_pr on origin/feature-s1.',
    'Assumption: Synthetic documents stand in for client data.',
    'Next action: owner review of candidate 1234567 (ready for owner review, not accepted, merged or deployed).',
  ]);
});

test('evidence separates executed failures, blocked checks, planned checks and stale receipts', () => {
  const lines = fiveLineReport({
    ...base(),
    receipts: [
      receipt('r-unit', 'unit', { state: 'fail', exitCode: 1, cause: 'exit_nonzero' }),
      receipt('r-old', 'lint', { candidateHead: 'f'.repeat(40) }),
    ],
    checkerResult: null,
    pendingApprovals: [],
    assumptions: [],
    readiness: { state: 'not_ready', reasons: ['check unit failed'] },
  });
  assert.equal(lines.length, 5);
  assert.equal(
    lines[1],
    'Evidence: executed 1 of 2 checks on 1234567: pass 0, fail 1, blocked 0; planned, not yet run: lint (1 stale receipt ignored); checker: not run.',
  );
  assert.equal(lines[2], 'Waiting decision: none.');
  assert.equal(lines[3], 'Assumption: none recorded.');
  assert.equal(lines[4], 'Next action: resolve: check unit failed (candidate 1234567 is not ready).');
});

test('report lines are single lines and secrets in free text are redacted', () => {
  const lines = fiveLineReport({
    ...base(),
    candidate: { ...candidate, changedPaths: [] },
    assumptions: [`line one\nline two token=${SECRETS.github}`],
    checkerResult: { ...checkerResult, verdict: 'blocked' },
  });
  assert.equal(lines.length, 5);
  for (const l of lines) assert.ok(!l.includes('\n'));
  assert.ok(!lines.join('').includes(SECRETS.github));
  assert.match(lines[0]!, /0 files changed\.$/);
  assert.match(lines[1]!, /checker: blocked\.$/);
});
