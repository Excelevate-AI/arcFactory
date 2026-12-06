import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPacket } from '../../src/packet/index.ts';
import { BASE, HEAD, readyInput, T0, T1 } from './fixtures.ts';

test('a ready packet starts with the status line and states exact identities', () => {
  const { markdown } = buildPacket(readyInput());
  assert.equal(markdown.split('\n')[0], 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)');
  assert.match(markdown, new RegExp(`^\\| Base SHA \\| ${BASE} \\|`, 'm'));
  assert.match(markdown, new RegExp(`^\\| Head SHA \\| ${HEAD} \\|`, 'm'));
  assert.match(markdown, /^\| Plan revision \| 3 \|/m);
  assert.match(markdown, new RegExp(`^\\| Checks observed at \\| ${T1} \\|`, 'm'));
  assert.match(markdown, new RegExp(`^\\| Generated at \\| ${T1} \\|`, 'm'));
});

test('a not-ready packet starts with NOT READY and lists the reasons', () => {
  const { markdown } = buildPacket(readyInput({
    readiness: { state: 'not_ready', reasons: ['required check lint is blocked'] },
  }));
  assert.equal(markdown.split('\n')[0], 'NOT READY');
  assert.match(markdown, /^- required check lint is blocked$/m);
});

test('the packet has no ANSI colour codes', () => {
  const { markdown, json } = buildPacket(readyInput());
  assert.doesNotMatch(markdown + JSON.stringify(json), /\u001b\[/);
});
void T0;
