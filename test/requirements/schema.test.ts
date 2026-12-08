import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REQUIREMENT_LIMITS, requirementsDigest, validateRequirements } from '../../src/requirements/schema.ts';

const base = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1, projectId: 'proj-1',
  requirements: [{ id: 'FR-1', kind: 'functional', text: 'A signed-in user can export their data.' }],
  ...over,
});
const errs = (raw: unknown): string[] => { const r = validateRequirements(raw); assert.equal(r.ok, false); return r.ok ? [] : r.errors; };

test('a valid file is accepted and normalised', () => {
  const r = validateRequirements(base({ requirements: [
    { id: 'FR-1', kind: 'functional', text: 'One.' }, { id: 'NFR-12', kind: 'quality', text: 'Two.', note: 'because' }, { id: 'AC-3', kind: 'acceptance', text: 'Three.' },
  ] }));
  assert.ok(r.ok);
  assert.equal(r.value.requirements.length, 3);
  assert.equal(r.value.requirements[1]!.note, 'because');
  assert.equal('note' in r.value.requirements[0]!, false);
});

test('every id rule: grammar, case, length, duplicates', () => {
  for (const bad of ['fr-1', 'FR1', 'FR-', 'FR-1234567', 'ABCDEFGHI-1', '1-FR', 'FR-1 ', ' FR-1', 'FR--1', 'F_R-1', '']) {
    assert.match(errs(base({ requirements: [{ id: bad, kind: 'functional', text: 't' }] })).join('\n'), /id .* must match/, JSON.stringify(bad));
  }
  for (const good of ['A-1', 'ABCDEFGH-123456', 'N1-0', 'FR-000001']) assert.ok(validateRequirements(base({ requirements: [{ id: good, kind: 'functional', text: 't' }] })).ok, good);
  assert.match(errs(base({ requirements: [{ id: 'FR-1', kind: 'functional', text: 'a' }, { id: 'FR-1', kind: 'quality', text: 'b' }] })).join('\n'), /duplicate requirement id FR-1/);
});

test('kind, text and note rules', () => {
  const one = (o: Record<string, unknown>) => errs(base({ requirements: [{ id: 'FR-1', kind: 'functional', text: 't', ...o }] })).join('\n');
  assert.match(one({ kind: 'nice' }), /kind must be one of functional, quality, acceptance/);
  assert.match(one({ kind: undefined }), /kind must be one of/);
  assert.match(one({ text: '' }), /text must be a non-empty string/);
  assert.match(one({ text: '   ' }), /text must be a non-empty string/);
  assert.match(one({ text: 5 }), /text must be a non-empty string/);
  assert.match(one({ text: 'x'.repeat(REQUIREMENT_LIMITS.textChars + 1) }), /text is longer than 600 characters/);
  assert.ok(validateRequirements(base({ requirements: [{ id: 'FR-1', kind: 'functional', text: 'x'.repeat(600) }] })).ok);
  assert.match(one({ note: 7 }), /note must be a string/);
  assert.match(one({ note: 'x'.repeat(601) }), /note is longer than 600 characters/);
});

test('shape rules: schemaVersion, projectId, array, count, unknown keys', () => {
  assert.match(errs(base({ schemaVersion: 2 })).join('\n'), /schemaVersion must be 1/);
  assert.match(errs(base({ schemaVersion: undefined })).join('\n'), /schemaVersion must be 1/);
  assert.match(errs(base({ projectId: '' })).join('\n'), /projectId must be a non-empty string/);
  assert.match(errs(base({ requirements: 'x' })).join('\n'), /requirements must be an array/);
  assert.match(errs(base({ requirements: [] })).join('\n'), /requirements must list at least one requirement/);
  assert.match(errs([]).join('\n'), /must be an object/);
  assert.match(errs(null).join('\n'), /must be an object/);
  assert.match(errs(base({ extra: 1 })).join('\n'), /extra: unknown key/);
  assert.match(errs(base({ requirements: [{ id: 'FR-1', kind: 'functional', text: 't', priority: 'high' }] })).join('\n'), /requirements\[0\]\.priority: unknown key/);
  assert.match(errs(base({ requirements: [1] })).join('\n'), /requirements\[0\] must be an object/);
  const many = Array.from({ length: 501 }, (_, i) => ({ id: `FR-${i + 1}`, kind: 'functional', text: 't' }));
  assert.match(errs(base({ requirements: many })).join('\n'), /more than 500 requirements/);
  const ok500 = Array.from({ length: 500 }, (_, i) => ({ id: `FR-${i + 1}`, kind: 'functional', text: 't' }));
  assert.ok(validateRequirements(base({ requirements: ok500 })).ok);
});

test('hostile input: __proto__ keys are unknown keys, never assigned', () => {
  const raw = JSON.parse('{"schemaVersion":1,"projectId":"p","__proto__":{"polluted":true},"requirements":[{"id":"FR-1","kind":"functional","text":"t","__proto__":{"x":1}}]}');
  const e = errs(raw).join('\n');
  assert.match(e, /__proto__: unknown key/);
  assert.match(e, /requirements\[0\]\.__proto__: unknown key/);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

test('hostile input: control, ANSI and bidi characters are refused and echoed as visible escapes, never raw', () => {
  const bad = ['red\u001b[31m', 'line\nbreak', 'bidi‮evil', 'zero​width', 'tab\there', 'nul\u0000', 'c1\u0085x'];
  for (const text of bad) {
    const e = errs(base({ requirements: [{ id: 'FR-1', kind: 'functional', text }] })).join('\n');
    assert.match(e, /text must not contain control, bidi or invisible characters/, JSON.stringify(text));
    assert.doesNotMatch(e, /[\u0000-\u0008\u000a-\u001f\u0085​‮]/, 'no raw control character echoed');
  }
  const idErr = errs(base({ requirements: [{ id: 'FR-1\u001b[2J', kind: 'functional', text: 't' }] })).join('\n');
  assert.doesNotMatch(idErr, /\u001b/);
  assert.match(idErr, /\\x1b/);
  const keyErr = errs(JSON.parse('{"schemaVersion":1,"projectId":"p","requirements":[{"id":"FR-1","kind":"functional","text":"t"}],"bad\\u001bkey":1}')).join('\n');
  assert.doesNotMatch(keyErr, /\u001b/);
  assert.match(errs(base({ projectId: 'p‮' })).join('\n'), /projectId/);
});

test('errors are collected, not first-only, and capped', () => {
  const e = errs(base({ requirements: [{ id: 'x', kind: 'z', text: '' }, { id: 'y', kind: 'z', text: '' }] }));
  assert.ok(e.length >= 6);
  const many = Array.from({ length: 400 }, () => ({ id: 'bad', kind: 'z', text: '' }));
  assert.ok(errs(base({ requirements: many })).length <= REQUIREMENT_LIMITS.maxErrors + 1);
});

test('the digest ignores key order, whitespace of the file and requirement order, and changes with any content edit', () => {
  const a = validateRequirements(base({ requirements: [{ id: 'FR-1', kind: 'functional', text: 'One.' }, { id: 'FR-2', kind: 'quality', text: 'Two.', note: 'n' }] }));
  const b = validateRequirements({ requirements: [{ note: 'n', text: 'Two.', kind: 'quality', id: 'FR-2' }, { text: 'One.', id: 'FR-1', kind: 'functional' }], projectId: 'proj-1', schemaVersion: 1 });
  assert.ok(a.ok && b.ok);
  assert.equal(requirementsDigest(a.value), requirementsDigest(b.value));
  assert.match(requirementsDigest(a.value), /^[0-9a-f]{64}$/);
  const edits: Array<(r: { requirements: Array<Record<string, unknown>>; projectId: string }) => void> = [
    (r) => { r.requirements[0]!['text'] = 'One!'; }, (r) => { r.requirements[0]!['kind'] = 'quality'; }, (r) => { r.requirements[1]!['note'] = 'm'; },
    (r) => { delete r.requirements[1]!['note']; }, (r) => { r.requirements[0]!['id'] = 'FR-9'; }, (r) => { r.requirements.pop(); }, (r) => { r.projectId = 'other'; },
    (r) => { r.requirements[0]!['text'] = 'One. '; },
  ];
  for (const [i, edit] of edits.entries()) {
    const copy = structuredClone(a.value) as unknown as { requirements: Array<Record<string, unknown>>; projectId: string };
    edit(copy);
    const v = validateRequirements(copy);
    assert.ok(v.ok, `edit ${i}`);
    assert.notEqual(requirementsDigest(v.value), requirementsDigest(a.value), `edit ${i} must change the digest`);
  }
});
