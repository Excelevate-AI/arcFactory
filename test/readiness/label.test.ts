import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReadiness, sliceLabel } from '../../src/readiness/index.ts';
import { greenInput, receipt, checkerPass, candidate, HEAD, OLD_HEAD, unitCheck, lintCheck } from './fixtures.ts';
import type { ReadinessInput } from '../../src/readiness/index.ts';

function labelFor(over: Partial<ReadinessInput> = {}, started = true) {
  const input = greenInput(over);
  return sliceLabel(evaluateReadiness(input), {
    candidate: input.candidate, currentHead: input.currentHead, checkerResult: input.checkerResult, started,
  });
}

test('a fully ready slice is labelled ready_for_owner_review', () => {
  assert.equal(labelFor(), 'ready_for_owner_review');
});

test('a slice not yet started with no candidate is not_started', () => {
  assert.equal(labelFor({ candidate: null, receipts: [], checkerResult: null }, false), 'not_started');
});

test('a started slice with no candidate yet is in_progress', () => {
  assert.equal(labelFor({ candidate: null, receipts: [], checkerResult: null }, true), 'in_progress');
});

test('a candidate still awaiting checks or review is in_progress', () => {
  assert.equal(labelFor({ receipts: [receipt(unitCheck)], checkerResult: null }), 'in_progress');
});

test('a failing check is in_progress (repairable), not blocked', () => {
  assert.equal(labelFor({ receipts: [receipt(unitCheck, { state: 'fail', exitCode: 1 }), receipt(lintCheck)] }), 'in_progress');
});

test('a blocked required check makes the slice blocked', () => {
  assert.equal(labelFor({ receipts: [receipt(unitCheck), receipt(lintCheck, { state: 'blocked', exitCode: null })] }), 'blocked');
});

test('a blocked checker verdict makes the slice blocked', () => {
  assert.equal(labelFor({ checkerResult: checkerPass({ verdict: 'blocked' }) }), 'blocked');
});

test('a head that moved after capture is stale, even when a check is blocked', () => {
  assert.equal(labelFor({ currentHead: OLD_HEAD, receipts: [receipt(lintCheck, { state: 'blocked', exitCode: null })] }), 'stale');
});

test('an unknown current head is stale', () => {
  assert.equal(labelFor({ currentHead: null }), 'stale');
});

test('a hand-made ready result for a stale candidate is still labelled stale', () => {
  const ready = evaluateReadiness(greenInput());
  assert.equal(sliceLabel(ready, { candidate: { ...candidate, head: HEAD }, currentHead: OLD_HEAD, checkerResult: null, started: true }), 'stale');
});
