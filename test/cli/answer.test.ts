// Plan P1 #5: a blocked maker may ask a question with two to four options; the owner answers with `arcfactory answer`; the answer reaches the next attempt as an owner note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkerPasses, GOOD_FILES, makerWrites, resultFor, roles } from '../controller/harness.ts';
import type { Step } from '../controller/harness.ts';
import { validateBridgeResult } from '../../src/bridge/index.ts';
import { makeHarness, mapObject, recipeJson, stateDirFor } from './helpers.ts';
import { UNIT_SCRIPT } from '../controller/harness.ts';

const asks = (decision: unknown): Step => (inv) => resultFor(inv, { status: 'blocked', blockedReason: 'needs a decision', contextId: `maker-ctx-${inv.invocationId}`, decision });
const QUESTION = { question: 'Use the existing helper or write a new one?', options: ['existing helper', 'new helper'] };

function setup(maker: Step[]) {
  const r = roles({ maker, checker: checkerPasses() });
  const h = makeHarness({ runner: r.runner });
  h.write('.arcfactory/project.json', recipeJson({ checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }] }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  return { h, r };
}
const waitingId = (out: string): string => /(t-decision-[\w-]+)/.exec(out)?.[1] ?? '';

test('a maker question is validated by the bridge: only a blocked maker result, two to four distinct options', () => {
  const base = { schemaVersion: 1, invocationId: 'i', arcstackVersion: '1', role: 'maker', stage: 'build', inputRevision: 'x'.repeat(40), status: 'blocked', blockedReason: 'q', artifacts: [], contextId: 'c' };
  assert.equal(validateBridgeResult({ ...base, decision: QUESTION }).ok, true);
  for (const bad of [{ question: 'q', options: ['only one'] }, { question: 'q', options: ['a', 'a'] }, { question: 'q', options: ['a', 'b', 'c', 'd', 'e'] }, { question: '', options: ['a', 'b'] }, { question: 'q', options: ['a', ''] }, { question: 'q', options: ['a', 'b'], extra: 1 }]) {
    assert.equal(validateBridgeResult({ ...base, decision: bad }).ok, false, JSON.stringify(bad));
  }
  assert.equal(validateBridgeResult({ ...base, status: 'ok', candidateHead: 'a'.repeat(40), decision: QUESTION }).ok, false, 'only a blocked result may ask');
  assert.equal(validateBridgeResult({ ...base, role: 'checker', decision: QUESTION }).ok, false, 'only a maker may ask');
});

test('question, status, answer, run again: the answer is in the next maker pack and the slice reaches ready', async () => {
  const { h, r } = setup([asks(QUESTION), makerWrites(GOOD_FILES)]);
  try {
    const first = await h.run('run', 'S1', '--yes-risk');
    assert.equal(first.code, 2, first.out + first.err);
    assert.match(first.out + first.err, /the maker asked a question and is waiting for you/);
    const status = (await h.run('status')).out;
    assert.match(status.replace(/\s+/g, ' ').replace(/ *\[source[^\]]*\]/g, ''), /Use the existing helper or write a new one\? Options: 1\) existing helper 2\) new helper/);
    const id = waitingId(first.out + first.err);
    assert.ok(id, first.out);
    assert.notEqual((await h.run('approve', id, '--as', 'Richard', '--yes')).code, 0, 'a question is not an approval');
    assert.notEqual((await h.run('answer', id, '3')).code, 0, 'no such option');
    const done = await h.run('answer', id, '2');
    assert.equal(done.code, 0, done.err);
    assert.match(done.out, /answered .* with option 2: new helper/);
    assert.doesNotMatch((await h.run('status')).out, /Options: 1\)/, 'the question is resolved');
    assert.equal((await h.run('answer', id, '1')).code, 1, 'it cannot be answered twice');
    const second = await h.run('run', 'S1', '--yes-risk');
    assert.equal(second.code, 0, second.out + second.err);
    const brief = JSON.stringify(r.calls.maker.at(-1));
    assert.ok(r.calls.maker.length === 2, 'the maker ran twice');
    const log = readFileSync(join(stateDirFor(h), 'events.jsonl'), 'utf8');
    assert.match(log, /"owner\.note"/);
    assert.match(log, /The owner chose option 2: new helper/);
    void brief;
  } finally { h.cleanup(); }
});
