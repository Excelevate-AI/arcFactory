// The floor lists pack.built with a citation and shows a Context line per slice card: sizes and omitted ids, never text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFloorModel } from '../../src/floor/model.ts';
import { renderFloorFragment } from '../../src/floor/render.ts';
import type { RunEvent } from '../../src/domain/types.ts';
import { everyStateLog, fullMap, NOW, policy } from '../floor/fixtures.ts';

const withPacks = (): { events: RunEvent[]; seqs: number[] } => {
  const events = everyStateLog();
  const seqs: number[] = [];
  let seq = events.length;
  for (const [role, bytes, omitted] of [['maker', 5120, ['history']], ['checker', 3000, []]] as const) {
    seq += 1; seqs.push(seq);
    events.push({
      seq, ts: new Date(Date.UTC(2026, 11, 6, 11, 0, seq)).toISOString(), type: 'pack.built', runId: 'run-S2', sliceId: 'S2', attempt: 1,
      data: { role, sliceId: 'S2', attempt: 1, budget: 16384, bytes, digest: 'd'.repeat(64), binding: 6, optionalIncluded: 2, omitted: [...omitted] },
    });
  }
  return { events, seqs };
};

test('a slice whose run recorded packs gets a Context entry with sizes and omitted ids, cited to the pack.built events', () => {
  const { events, seqs } = withPacks();
  const m = buildFloorModel({ policy, map: fullMap(), events, now: NOW });
  const s2 = m.slices.find((s) => s.id === 'S2')!;
  assert.deepEqual(s2.context?.packs.map((p) => [p.role, p.bytes, p.budget, p.omitted]), [['maker', 5120, 16384, ['history']], ['checker', 3000, 16384, []]]);
  assert.deepEqual(s2.context?.cite.seqs, seqs);
  for (const q of seqs) assert.ok(m.log.some((l) => l.seq === q && l.type === 'pack.built'), 'the Log lists the cited event');
  assert.ok(s2.cites.includes(seqs[0]!));
});

test('a slice with no packs has no Context entry; the other slices are unchanged', () => {
  const { events } = withPacks();
  const m = buildFloorModel({ policy, map: fullMap(), events, now: NOW });
  assert.equal(m.slices.find((s) => s.id === 'S1')!.context, undefined);
  const before = buildFloorModel({ policy, map: fullMap(), events: everyStateLog(), now: NOW });
  assert.deepEqual(before.slices.map((s) => s.context), before.slices.map(() => undefined));
});

test('the card prints a Context line with bytes, budget and omitted ids, and no text', () => {
  const { events, seqs } = withPacks();
  const html = renderFloorFragment(buildFloorModel({ policy, map: fullMap(), events, now: NOW }));
  assert.match(html, /Context: maker 5120 of 16384 bytes, omitted history; checker 3000 of 16384 bytes, nothing omitted/);
  assert.match(html, new RegExp(`href="#ev-${seqs[0]}"`));
  assert.match(html, new RegExp(`id="ev-${seqs[0]}"><span class="log__seq">#${seqs[0]}</span><code>pack\\.built</code>`));
  assert.ok(!html.includes('d'.repeat(64)), 'the digest is not shown on the card');
});

test('hostile values in a pack.built event are escaped or dropped, never rendered as markup', () => {
  const { events } = withPacks();
  const last = events[events.length - 1]!;
  last.data = { ...last.data, role: '<img src=x onerror=alert(1)>', omitted: ['<script>x</script>', 42, { a: 1 }] };
  const html = renderFloorFragment(buildFloorModel({ policy, map: fullMap(), events, now: NOW }));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<script>x'));
});

test('a run refused for pack_budget_too_small is a refusal at the door with the reason, not a hidden slice', () => {
  const events = everyStateLog();
  let seq = events.length;
  const push = (type: RunEvent['type'], data: Record<string, unknown>) => { seq += 1; events.push({ seq, ts: new Date(Date.UTC(2026, 11, 6, 12, 0, seq)).toISOString(), type, runId: 'run-S15', sliceId: 'S15', data }); };
  push('run.started', { mode: 'guided' });
  push('slice.admitted', { owner: 'richard', planRevision: 3, size: 'feature', requiredGates: [], mode: 'guided' });
  push('slice.label', { label: 'blocked', stopReason: 'pack_budget_too_small', reasons: ['pack_budget_too_small: raise contextBudgetBytes'] });
  push('run.finished', { label: 'blocked', stopReason: 'pack_budget_too_small', attempts: 0 });
  const m = buildFloorModel({ policy, map: fullMap(), events, now: NOW });
  const s = m.slices.find((x) => x.id === 'S15')!;
  assert.equal(s.state, 'refused');
  assert.match(s.waitingOn.text, /No maker started: pack_budget_too_small: raise contextBudgetBytes/);
});
