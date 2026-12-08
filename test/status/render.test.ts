import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus, renderStatus } from '../../src/status/index.ts';
import { NOW, map, policy, returningOwner } from './fixtures.ts';

test('AF-030: the returning owner sees all seven items in one plain-text screen', () => {
  const text = renderStatus(projectStatus({ map, policy, events: returningOwner(), now: NOW }));
  for (const expected of [
    // 1 approved outcome, plan revision, approval state
    'Teams can read citations for documents they are permitted to see',
    'Plan revision 2: APPROVED by richard',
    // 2 current slice and next dependency-ready slice
    'Current: S2 Citation endpoint',
    'Next ready: S3 Answer UI',
    // 3 candidate
    'base 1111111 head abcdef1 (attempt 1)',
    // 4 check state with observed time
    'unit: pass, observed 2026-12-06T10:08:00.000Z',
    'lint: fail (exit_nonzero), observed 2026-12-06T10:09:00.000Z',
    // 5 waiting decisions
    'Which tenant header names the team?',
    'approve export_packet on docs/proof',
    // 6 next owner and the one safe action
    'Owner: richard',
    'Action: Answer "Which tenant header names the team?"',
    // 7 source time
    'Latest event: 2026-12-06T10:11:00.000Z (seq 11)',
    'Checked at: 2026-12-06T11:00:00.000Z',
  ]) assert.ok(text.includes(expected), `missing: ${expected}\n---\n${text}`);
  for (const heading of [
    '1. APPROVED OUTCOME AND PLAN', '2. SLICES', '3. CANDIDATE', '4. CHECKS', '5. WAITING DECISIONS', '6. NEXT OWNER AND ACTION', '7. SOURCE TIME',
  ]) assert.ok(text.includes(heading), `missing heading: ${heading}`);
});

test('the rendering has no ANSI escapes or box-drawing glyphs and respects the width', () => {
  for (const width of [40, 60, 80, 120]) {
    const text = renderStatus(projectStatus({ map, policy, events: returningOwner(), now: NOW }), { width });
    assert.equal(/\u001b/.test(text), false);
    assert.equal(/[─-╿]/.test(text), false);
    for (const line of text.split('\n')) assert.ok(line.length <= width, `${line.length} > ${width}: ${line}`);
  }
});
