import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, recipeJson } from './helpers.ts';

test('doctor without a project recipe exits 1, names the repair, and prints the NFR-08 error shape', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('doctor');
    assert.equal(r.code, 1);
    assert.match(r.out, /\[blocked\] project-policy: \.arcfactory\/project\.json not found\./);
    assert.match(r.out, /repair: Run "arcfactory start" to propose \.arcfactory\/project\.json/);
    assert.equal(r.err, [
      'error: doctor found a blocked prerequisite: arcstack',
      'stage: doctor',
      'work changed: no',
      'candidate: none',
      'next: Create or fix .arcfactory/project.json with an arcstackVersion pin (run "arcfactory start" if it is absent).',
      '',
    ].join('\n'));
  } finally { h.cleanup(); }
});

test('doctor with a valid recipe exits 0 and --json is machine readable', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    const text = await h.run('doctor');
    assert.equal(text.code, 0);
    assert.match(text.out, /\[ok\] project-policy: Recipe loaded for project "proj-cli"\./);
    assert.match(text.out, /Can admit maker: yes/);
    const json = await h.run('doctor', '--json');
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.out) as { canPlan: boolean; canAdmitMaker: boolean; items: { id: string }[] };
    assert.equal(parsed.canPlan, true);
    assert.equal(parsed.canAdmitMaker, true);
    assert.ok(parsed.items.some((i) => i.id === 'project-policy'));
    assert.equal(/\u001b/.test(text.out), false);
  } finally { h.cleanup(); }
});
