import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus, renderStatus, statusAsJson } from '../../src/status/index.ts';
import { BASE, HEAD_A, NOW, log, map, policy, returningOwner } from './fixtures.ts';

test('statusAsJson is the model itself, with a schema tag, and carries source links for each claim', () => {
  const m = projectStatus({ map, policy, events: returningOwner(), now: NOW });
  const parsed = JSON.parse(statusAsJson(m));
  assert.equal(parsed.schema, 'arcfactory.status/1');
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(m)));
  assert.equal(parsed.outcome.source, 'docs/arcfactory/map.json');
  assert.equal(parsed.candidate.source, 'event 7');
  assert.deepEqual(parsed.checks.map((c: { source: string }) => c.source), ['event 8', 'event 9']);
  assert.deepEqual(parsed.waiting.map((w: { source: string }) => w.source), ['event 10', 'event 11']);
  assert.equal(parsed.next.source, 'event 10');
  assert.ok(statusAsJson(m).endsWith('\n'));
});

test('terminal control sequences in event text never reach the screen', () => {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('decision.queued', { id: 'd', question: '\u001b[31mDrop the table?\u001b[0m\r\nreally\u0007', owner: 'ri\u001bchard' });
  const text = renderStatus(projectStatus({ map, policy, events: l.events, now: NOW }));
  assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text), false);
  assert.ok(text.includes('[31mDrop the table? [0m really'), text);
});

test('credentials in event text are redacted from the screen and the JSON', () => {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('decision.queued', { id: 'd', question: 'Use token ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 for the export?' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(renderStatus(m).includes('ghp_'), false);
  assert.equal(JSON.stringify(m).includes('ghp_'), false);
  assert.match(renderStatus(m), /\[REDACTED:github-token\]/);
});

test('malformed records are ignored and reported, never trusted', () => {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('candidate.captured', { base: BASE, head: HEAD_A }, { sliceId: 'S2', attempt: 1 });
  const bad = l.push('check.receipt', { checkId: 'unit', candidateHead: HEAD_A, state: 'green', startedAt: 'yesterday' }, { sliceId: 'S2' });
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(m.checks.find((c) => c.id === 'unit')!.state, 'planned');
  assert.deepEqual(m.warnings, [`event ${bad.seq} check.receipt ignored: malformed receipt`]);
  assert.match(renderStatus(m), /Warnings:\n\s+- event 3 check\.receipt ignored: malformed receipt/);
});

test('the run state follows run.started, run.finished and run.cancelled', () => {
  const l = log();
  l.push('run.started');
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  assert.equal(projectStatus({ map, policy, events: l.events, now: NOW }).slices.current?.run, 'running');
  l.push('run.cancelled');
  const m = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(m.slices.current?.run, 'cancelled');
  assert.match(renderStatus(m), /Current: S2 Citation endpoint \(in_progress, run cancelled\)/);
  l.push('run.finished', { stopReason: 'cancelled' });
  const after = projectStatus({ map, policy, events: l.events, now: NOW });
  assert.equal(after.slices.current?.run, 'cancelled', 'the run.finished the controller writes after a cancellation must not hide it');
  assert.match(renderStatus(after), /run cancelled\)/);
});

test('a bare run.finished after run.cancelled still reads as cancelled; a resumed run that then finishes reads as finished', () => {
  const l = log();
  l.push('run.started');
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('run.cancelled');
  l.push('run.finished');
  assert.equal(projectStatus({ map, policy, events: l.events, now: NOW }).slices.current?.run, 'cancelled');
  l.push('note', { kind: 'run.resumed' });
  assert.equal(projectStatus({ map, policy, events: l.events, now: NOW }).slices.current?.run, 'running');
  l.push('run.finished', { stopReason: 'ready' });
  assert.equal(projectStatus({ map, policy, events: l.events, now: NOW }).slices.current?.run, 'finished');
});

test('status does not mutate its inputs and is deterministic', () => {
  const events = returningOwner();
  const before = JSON.stringify([map, policy, events]);
  const a = statusAsJson(projectStatus({ map, policy, events, now: NOW }));
  const b = statusAsJson(projectStatus({ map, policy, events, now: NOW }));
  assert.equal(a, b);
  assert.equal(JSON.stringify([map, policy, events]), before);
});

test('very long unbroken text is hard-wrapped to the width', () => {
  const l = log();
  l.push('slice.admitted', {}, { sliceId: 'S2' });
  l.push('decision.queued', { id: 'd', question: 'x'.repeat(300) });
  const text = renderStatus(projectStatus({ map, policy, events: l.events, now: NOW }), { width: 50 });
  for (const line of text.split('\n')) assert.ok(line.length <= 50, `${line.length}: ${line}`);
  assert.ok(text.replaceAll(/\s/g, '').includes('x'.repeat(300)));
});

test('an empty project still renders all seven headings', () => {
  const text = renderStatus(projectStatus({ map: null, policy, events: [], now: NOW }));
  for (let n = 1; n <= 7; n++) assert.match(text, new RegExp(`^${n}\\. `, 'm'));
});
