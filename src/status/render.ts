import type { RenderOptions, StatusModel } from './types.ts';

const DEFAULT_WIDTH = 80;
const short = (sha: string | null): string => (sha ? sha.slice(0, 7) : 'none');

/** Greedy word wrap with a hanging indent. Words longer than the line are broken so no line exceeds `width`. */
function wrap(text: string, width: number, indent: string, hang: string): string[] {
  return wrapWords(text.replace(/\[[^\]]*\]/g, (m) => m.replace(/ /g, '\u0001')), width, indent, hang).map((l) => l.replaceAll('\u0001', ' '));
}

function wrapWords(text: string, width: number, indent: string, hang: string): string[] {
  const lines: string[] = [];
  let cur = indent;
  let empty = true;
  const flush = () => { lines.push(cur); cur = hang; empty = true; };
  for (let word of text.split(/\s+/).filter(Boolean)) {
    // A word (a timestamp, an id) that does not fit the rest of this line but fits a line of its own moves down whole instead of being cut.
    if (!empty && word.length > width - cur.length - 1 && word.length <= width - hang.length) flush();
    while (word.length > width - cur.length - (empty ? 0 : 1)) {
      const room = width - cur.length - (empty ? 0 : 1);
      if (room <= 0 || (!empty && room < 8)) { flush(); continue; }
      cur += (empty ? '' : ' ') + word.slice(0, room);
      word = word.slice(room);
      flush();
    }
    if (!empty && cur.length + 1 + word.length > width) flush();
    cur += (empty ? '' : ' ') + word;
    empty = false;
  }
  if (!empty || lines.length === 0) lines.push(cur);
  return lines;
}

export function renderStatus(model: StatusModel, opts: RenderOptions = {}): string {
  const width = Math.max(20, opts.width ?? DEFAULT_WIDTH);
  const out: string[] = [];
  const line = (text: string, indent = '   ') => out.push(...wrap(text, width, indent, indent + '  '));
  const heading = (text: string) => { out.push(''); out.push(...wrap(text, width, '', '')); };

  out.push(...wrap(`ARCFACTORY STATUS: ${model.projectId}`, width, '', ''));

  heading('1. APPROVED OUTCOME AND PLAN');
  line(`Outcome: ${model.outcome.text ?? 'none (no project map)'}`);
  const a = model.outcome.approval;
  line(model.outcome.unavailable
    ? `Plan revision ${model.outcome.planRevision ?? '-'}: UNAVAILABLE, ${model.outcome.source} is missing`
    : a.state === 'approved'
    ? `Plan revision ${model.outcome.planRevision}: APPROVED by ${a.approver}`
    : `Plan revision ${model.outcome.planRevision ?? '-'}: PROPOSAL, not approved${a.approvedRevision !== null ? ` (approval is for revision ${a.approvedRevision})` : ''}`);
  line(`[source: ${model.outcome.source}]`);
  line(model.boundary.line);
  line(`[source: ${model.boundary.source}]`);
  if (model.requirements) {
    line(model.requirements.line);
    line(model.requirements.key);
    line(`[source: ${model.requirements.source}]`);
  }

  heading('2. SLICES');
  const cur = model.slices.current;
  line(cur ? `Current: ${cur.id} ${cur.title} (${cur.label}${cur.run === 'running' ? '' : `, run ${cur.run.replace('_', ' ')}`})${cur.covers ? ` [covers ${cur.covers.join(', ')}]` : ''}` : 'Current: none');
  const nx = model.slices.next;
  line(nx ? `Next ready: ${nx.id} ${nx.title}${nx.covers ? ` [covers ${nx.covers.join(', ')}]` : ''}${nx.blockedBy ? ` (cannot start: ${nx.blockedBy})` : ''}` : 'Next ready: none');

  heading('3. CANDIDATE');
  const c = model.candidate;
  line(c.state === 'none'
    ? 'Candidate: none'
    : `Candidate: base ${short(c.base)} head ${short(c.head)} (attempt ${c.attempt ?? '-'})${c.state === 'invalidated' ? ' INVALIDATED' : ''}`);
  if (c.supersededHeads.length > 0) line(`Superseded heads: ${c.supersededHeads.map(short).join(', ')}`);
  line(`[source: ${c.source}]`);

  heading('4. CHECKS');
  if (model.checks.length === 0) line('No required checks configured.');
  for (const k of model.checks) {
    const state = k.state === 'unavailable' ? 'UNAVAILABLE' : k.state;
    line(`${k.id}: ${state}${k.cause ? ` (${k.cause})` : ''}${k.observedAt ? `, observed ${k.observedAt}` : ', not observed'} [source: ${k.source}]`);
  }
  const r = model.ready;
  line(r.claim === 'ready_for_owner_review'
    ? 'Ready: READY FOR OWNER REVIEW (not accepted, not merged, not deployed)'
    : r.claim === 'withdrawn' ? `Ready: WITHDRAWN (${r.reasons.join('; ')})` : `Ready: no${r.reasons.length ? ` (${r.reasons.join('; ')})` : ''}`);

  heading('5. WAITING DECISIONS');
  if (model.waiting.length === 0) line('None.');
  for (const w of model.waiting) line(`- ${w.text} (owner ${w.owner}) [source: ${w.source}]`);

  for (const b of model.blocked) line(`BLOCKED: ${b.text} [source: ${b.source}]`);

  heading('6. NEXT OWNER AND ACTION');
  line(`Owner: ${model.next.owner}`);
  line(`Action: ${model.next.action}`);
  line(`[source: ${model.next.source}]`);

  heading('7. SOURCE TIME');
  line(`Latest event: ${model.sourceTime.latestEventAt ?? 'none'}${model.sourceTime.latestEventSeq !== null ? ` (seq ${model.sourceTime.latestEventSeq})` : ''}`);
  line(`Checked at: ${model.sourceTime.checkedAt}`);
  for (const src of model.sourceTime.sources) {
    line(`${src.source}: ${src.available ? `available${src.at ? `, modified ${src.at}` : ''}` : 'UNAVAILABLE'}`);
  }
  if (model.warnings.length > 0) {
    heading('Warnings:');
    for (const w of model.warnings) line(`- ${w}`);
  }
  return `${out.join('\n')}\n`;
}

/** Machine-readable twin of the screen: the same model, stable key order, one trailing newline. */
export function statusAsJson(model: StatusModel): string {
  return `${JSON.stringify(model, null, 2)}\n`;
}
