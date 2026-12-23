// Review #3, L1: `closureDigest` pins only static relative .ts imports. This test fails when a file in the launcher's closure gains a dynamic import,
// a require call or a package import, because that code would run without being covered by the pin (the launcher refuses a changed closure, not a new import it never sees).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHER = resolve(ROOT, 'src', 'runner-profile', 'rooms-runner.ts');
const STATIC = /(?:^|\n)\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const LOOSE = /(?:^|[^\w.$])(?:import|require)\s*\(|(?:^|\n)\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]((?!\.{1,2}\/|node:)[^'"]+)['"]|(?:^|\n)\s*import\s*['"]((?!\.{1,2}\/|node:)[^'"]+)['"]/;
/** Files whose text legitimately contains the word as data: a JavaScript snippet sent into a room as a string, never loaded by the launcher. */
const DATA_ONLY = new Set(['src/rooms/egress-gate.ts']);

function closure(entry: string): string[] {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length > 0) {
    const f = todo.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(STATIC)) todo.push(resolve(dirname(f), (m[1] ?? m[2])!));
  }
  return [...seen].sort();
}

test('the launcher closure has no dynamic import, require call or package import the pin would not cover (review #3, L1)', () => {
  const files = closure(LAUNCHER);
  assert.ok(files.length > 5, 'the closure was found');
  const bad: string[] = [];
  for (const f of files) {
    const rel = relative(ROOT, f).split('\\').join('/');
    if (DATA_ONLY.has(rel)) continue;
    const m = LOOSE.exec(readFileSync(f, 'utf8'));
    if (m) bad.push(`${rel}: ${JSON.stringify(m[0].trim().slice(0, 60))}`);
  }
  assert.deepEqual(bad, []);
});

test('control: the detector does see a dynamic import, a require call and a package import', () => {
  for (const sample of ["const m = await import('./x.ts');", "const n = require('net');", "import pkg from 'left-pad';", "import 'left-pad';"]) assert.ok(LOOSE.test(sample), sample);
  for (const ok of ["import { a } from './a.ts';", "import { b } from 'node:fs';", "export * from '../c.ts';"]) assert.equal(LOOSE.test(ok), false, ok);
});
