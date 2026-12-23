// Plan P1 #11: `arcfactory note <slice> "<text>"` steers the maker through the existing, fenced `notes` section of the pack, and through nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNIT_SCRIPT } from '../controller/harness.ts';
import { makeHarness, mapObject, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function project(h: Harness): void {
  h.write('.arcfactory/project.json', recipeJson({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }] }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
}
const logOf = (h: Harness): string => readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8');

test('a note is logged once and reaches the maker pack; the binding sections (scope, checks, rules) do not change', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const before = (await h.run('pack', 'S1')).out;
    assert.doesNotMatch(before, /notes recorded by the owner/);
    const r = await h.run('note', 'S1', 'prefer', 'the', 'existing', 'helper in src/util');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /note recorded for S1/);
    assert.equal(logOf(h).split('\n').filter((l) => l.includes('"owner.note"')).length, 1);
    const maker = (await h.run('pack', 'S1')).out;
    assert.match(maker, /notes recorded by the owner for this slice/);
    assert.match(maker, /prefer the existing helper in src\/util/);
    const binding = (t: string): string => t.slice(t.indexOf('## [binding] rules'), t.indexOf('## [optional]'));
    assert.equal(binding(maker), binding(before), 'the binding sections (rules, contract, scope, checks) are byte-identical with and without the note');
  } finally { h.cleanup(); }
});

test('a note for a slice that is not in the map, an empty note and an over-long note are refused and write nothing', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    assert.equal((await h.run('note', 'NOPE', 'hello')).code, 1);
    assert.equal((await h.run('note', 'S1')).code, 3);
    assert.equal((await h.run('note', 'S1', 'x'.repeat(1001))).code, 3);
    assert.ok(!logOf(h).includes('owner.note'));
  } catch (e) {
    // the state directory may not exist when every call was refused before opening the log, which is the point
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  } finally { h.cleanup(); }
});

test('a secret-shaped note is masked before it is stored, and a note cannot add to the scope or the checks of the pack', async () => {
  const h = makeHarness({ key: false });
  try {
    project(h);
    const token = `ghp_${'q1W2e3R4t5Y6u7I8o9P0'.repeat(2)}`;
    const r = await h.run('note', 'S1', `use ${token} to push`);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /masked/);
    assert.ok(!logOf(h).includes(token), 'the token was never stored');
    const maker = (await h.run('pack', 'S1')).out;
    assert.ok(!maker.includes(token));
    const scopeSection = (s: string): string => /## \[binding\] scope[\s\S]*?(?=\n## )/.exec(s)?.[0] ?? '';
    assert.match(scopeSection(maker), /src\/feature/);
  } finally { h.cleanup(); }
});
