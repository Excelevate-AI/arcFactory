import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildBrief } from '../../src/plan/index.ts';

test('a complete brief has goal, constraints, definition of done and sourced assumptions (AF-004)', () => {
  const r = buildBrief({
    goal: '  Build a private-document assistant with verifiable citations.  ',
    constraints: ['Synthetic documents only'],
    definitionOfDone: ['A denied read returns no excerpt'],
    assumptions: [{ text: 'Teams are the tenant unit', source: 'owner chat 2026-12-01' }],
  });
  assert.deepEqual(r, {
    ok: true,
    value: {
      goal: 'Build a private-document assistant with verifiable citations.',
      constraints: ['Synthetic documents only'],
      definitionOfDone: ['A denied read returns no excerpt'],
      assumptions: [{ text: 'Teams are the tenant unit', source: 'owner chat 2026-12-01' }],
    },
  });
});

test('constraints and assumptions default to empty lists', () => {
  const r = buildBrief({ goal: 'Fix the login redirect', definitionOfDone: ['Login lands on the dashboard'] });
  assert.deepEqual(r, {
    ok: true,
    value: { goal: 'Fix the login redirect', constraints: [], definitionOfDone: ['Login lands on the dashboard'], assumptions: [] },
  });
});

test('an empty goal names the missing decision (AF-005)', () => {
  const r = buildBrief({ goal: '   ', definitionOfDone: ['x'] });
  assert.deepEqual(r, { ok: false, errors: ['missing decision: goal. State in one sentence what should exist or change.'] });
});

test('an empty definition of done names the missing decision (AF-005)', () => {
  const missing = { ok: false, errors: ['missing decision: definition of done. State at least one observable result that means this is finished.'] };
  assert.deepEqual(buildBrief({ goal: 'g' }), missing);
  assert.deepEqual(buildBrief({ goal: 'g', definitionOfDone: ['  '] }), missing);
});

test('an assumption without a source is refused, and all problems are reported together', () => {
  const r = buildBrief({
    goal: '',
    definitionOfDone: ['done'],
    assumptions: [{ text: 'Users are in one region', source: '' }, { text: 'Fine', source: 'PRD s3' }],
  });
  assert.deepEqual(r, {
    ok: false,
    errors: [
      'missing decision: goal. State in one sentence what should exist or change.',
      'assumption "Users are in one region" has no source; name where it came from or remove it',
    ],
  });
});
