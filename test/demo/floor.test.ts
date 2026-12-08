// The demo's floor checks must be able to fail: each one is shown a doctored page, log or model and has to say no.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { floorAssertions } from '../../src/demo/floor.ts';
import { GATE4_SENTENCE, buildFloorModel } from '../../src/floor/model.ts';
import { renderFloorPage } from '../../src/floor/render.ts';
import { everyStateLog, fullMap, NOW, policy, head } from '../floor/fixtures.ts';

const map = fullMap();
const events = everyStateLog();
const model = buildFloorModel({ policy, map, events, now: NOW, simulated: true });
const page = renderFloorPage(model, { mode: 'static' });
const log = Buffer.from('a\nb\n');
const held = (over: { page?: string; m?: typeof model; before?: Buffer; after?: Buffer; finalHead?: string } = {}) =>
  floorAssertions(over.m ?? model, over.page ?? page, events, over.before ?? log, over.after ?? log, map, over.finalHead ?? head(1));
const failing = (list: ReturnType<typeof held>): string[] => list.filter((a) => !a.ok).map((a) => a.id);

test('on a faithful snapshot every floor check holds', () => {
  assert.deepEqual(failing(held()), []);
  assert.equal(held().length, 6);
});

test('each floor check fails when the thing it watches is wrong', () => {
  assert.ok(failing(held({ page: page.replace('<main', '<form action="/x"><main') })).includes('floor-self-contained'));
  assert.ok(failing(held({ page: page.replace('</body>', '<img src="https://example.com/p.png"></body>') })).includes('floor-self-contained'));
  assert.ok(failing(held({ page: page.replaceAll(GATE4_SENTENCE, '') })).includes('floor-labelled-simulated'));
  assert.ok(failing(held({ m: { ...model, simulated: { ...model.simulated, on: false } } })).includes('floor-labelled-simulated'));
  assert.ok(failing(held({ m: { ...model, lanes: {}, unplaced: [] } })).includes('floor-every-slice-placed'));
  assert.ok(failing(held({ finalHead: head(99) })).includes('floor-final-candidate'));
  const dangling = { ...model, log: [...model.log, { seq: 99999, type: 'x', ts: NOW, sliceId: null, attempt: null, runId: 'r' }] };
  assert.ok(failing(held({ m: dangling })).includes('floor-citations-exist'));
  assert.ok(failing(held({ after: Buffer.from('a\nb\nc\n') })).includes('floor-derived-only'));
});
