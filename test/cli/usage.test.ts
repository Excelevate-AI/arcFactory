import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, mapJson, recipeJson } from './helpers.ts';

test('an unknown command prints usage on stderr and exits 3', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('frobnicate');
    assert.equal(r.code, 3);
    assert.match(r.err, /unknown command "frobnicate"/);
    assert.match(r.err, /usage: arcfactory <command>/);
  } finally { h.cleanup(); }
});

test('--help prints usage on stdout and exits 0; a command --help describes that command', async () => {
  const h = makeHarness();
  try {
    const top = await h.run('--help');
    assert.equal(top.code, 0);
    assert.match(top.out, /usage: arcfactory <command>/);
    assert.match(top.out, /requirements init\|check\|show\|approve/, 'the requirements ledger is listed');
    assert.match(top.out, /pack <sliceId> \[--role maker\|checker\|repair\] \[--bytes N\] \[--section <id>\] \[--json\]/, 'the slice pack preview is listed');
    assert.match(top.out, /lens build\|find\|users\|blast\|route\|mcp/, 'the lens is listed');
    assert.match(top.out, /stats \[--json\] \[--project <path>\] \[--since <date>\]/, 'stats is listed');
    assert.match(top.out, /snag "<text>" \[--command <name>\] \[--json\] \| snag list \[--json \| --text\]/, 'snag is listed');
    assert.match(top.out, /demo \[--open\]/, 'demo --open is listed');
    const doc = await h.run('doctor', '--help');
    assert.equal(doc.code, 0);
    assert.match(doc.out, /^usage: arcfactory doctor \[--json\]/);
    const none = await h.run();
    assert.equal(none.code, 3);
  } finally { h.cleanup(); }
});

test('inherited object keys are not commands', async () => {
  const h = makeHarness();
  try {
    for (const name of ['constructor', 'toString', '__proto__']) assert.equal((await h.run(name)).code, 3);
  } finally { h.cleanup(); }
});

test('every command answers --help with its own usage and exit 0, and a bad flag is a usage error', async () => {
  const h = makeHarness();
  try {
    for (const name of ['approve', 'attest', 'demo', 'doctor', 'enroll', 'floor', 'handbook', 'init', 'lens', 'note', 'pack', 'packet', 'plan', 'requirements', 'resume', 'run', 'runner-profile', 'skill', 'snag', 'start', 'stats', 'status', 'survey']) {
      const r = await h.run(name, '--help');
      assert.equal(r.code, 0, name);
      assert.ok(r.out.startsWith(`usage: arcfactory ${name}`), `${name}: ${r.out.slice(0, 60)}`);
    }
    const bad = await h.run('status', '--colour');
    assert.equal(bad.code, 3);
    assert.match(bad.err, /^error: .*--colour/);
    assert.equal((await h.run('plan')).code, 3);
    assert.equal((await h.run('plan', 'frob')).code, 3);
    assert.equal((await h.run('packet', 'frob')).code, 3);
    assert.equal((await h.run('requirements')).code, 3);
    assert.equal((await h.run('requirements', 'frob')).code, 3);
    assert.equal((await h.run('lens')).code, 3);
    assert.equal((await h.run('lens', 'frob')).code, 3);
    assert.equal((await h.run('snag')).code, 3);
    assert.equal((await h.run('snag', 'list', 'frob')).code, 3);
    assert.equal((await h.run('stats', '--since', 'soon')).code, 3);
    assert.equal((await h.run('demo', '--frob')).code, 3);
  } finally { h.cleanup(); }
});

test('an unexpected exception still ends in the five-line error shape and exit 1', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    h.write('docs/arcfactory/map.json', mapJson());
    h.io.runner = () => { throw new Error('boom'); };
    const r = await h.run('run', 'S1', '--yes-risk');
    assert.equal(r.code, 1);
    assert.equal(r.err, [
      'error: unexpected failure: boom',
      'stage: run',
      'work changed: unknown',
      'candidate: none',
      'next: Run "arcfactory status" to see the state, then retry; report this if it repeats.',
      '',
    ].join('\n'));
  } finally { h.cleanup(); }
});
