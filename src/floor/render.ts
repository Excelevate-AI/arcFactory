// Model -> HTML. Plain template strings, no randomness and no clock: the same model gives the same bytes. Every dynamic string goes through `esc`
// (control characters made visible first, then HTML-escaped for text and quoted attributes). The page has no form, no handler attribute, no
// style attribute and no external reference; its only script is one hashed block.
import { createHash } from 'node:crypto';
import { escapeControl } from '../packet/index.ts';
import { LIVE_SCRIPT, STATIC_SCRIPT } from './script.ts';
import { CSS } from './style.ts';
import { UNPLACED } from './stations.ts';
import type { IconShape, Tone } from './stations.ts';
import type { CheckChip, Cite, FloorModel, FloorSlice, JudgeView, ProofLine } from './types.ts';

/** Marks a file as one `arcfactory floor` wrote, so a later run may replace it and never replaces anything else. */
export const GENERATOR = 'arcfactory-floor/1';

export type FloorMode = 'static' | 'live';
export interface PageOptions {
  mode: FloorMode;
  /** The session token. Accepted so a caller can pass what it has, but it is never written into the page: the cookie carries it. */
  token?: string;
}

/** Text and quoted-attribute escaper. Control, bidi and ANSI characters become visible escapes first; then & < > " ' ` are entities. */
export function esc(value: unknown): string {
  return escapeControl(String(value))
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/`/g, '&#96;');
}

const sha = (s: string): string => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

export function contentSecurityPolicy(mode: FloorMode): string {
  const script = mode === 'live' ? LIVE_SCRIPT : STATIC_SCRIPT;
  return [
    "default-src 'none'", `style-src ${sha(CSS)}`, `script-src ${sha(script)}`, "img-src 'none'", `connect-src ${mode === 'live' ? "'self'" : "'none'"}`,
    "form-action 'none'", "base-uri 'none'",
  ].join('; ');
}

const SHAPES: Record<IconShape, string> = {
  check: '<path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  dot: '<circle cx="8" cy="8" r="4.2" fill="currentColor"/>',
  triangle: '<path d="M8 1.8l6.4 11.4H1.6z" fill="currentColor"/>',
  hourglass: '<path d="M4 2h8M4 14h8M5 2c0 3.6 3 4.2 3 6s-3 2.4-3 6M11 2c0 3.6-3 4.2-3 6s3 2.4 3 6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  cross: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>',
  ring: '<circle cx="8" cy="8" r="4.2" fill="none" stroke="currentColor" stroke-width="1.9"/>',
};
/** Decorative: the word next to it says the same thing. */
const icon = (shape: IconShape): string => `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">${SHAPES[shape]}</svg>`;

const CHECK_LOOK: Record<CheckChip['state'], { tone: Tone; icon: IconShape }> = {
  pass: { tone: 'pass', icon: 'check' }, fail: { tone: 'blocked', icon: 'cross' }, blocked: { tone: 'blocked', icon: 'cross' }, stale: { tone: 'attention', icon: 'triangle' },
  planned: { tone: 'idle', icon: 'ring' }, unavailable: { tone: 'attention', icon: 'triangle' }, not_applicable: { tone: 'idle', icon: 'ring' },
};

const evLink = (seq: number, label = `event ${seq}`, id = ''): string => `<a href="#ev-${seq}"${id ? ` id="${esc(id)}"` : ''}>${esc(label)}</a>`;
const citeText = (c: Cite): string => {
  if (c.seqs.length > 0) return c.seqs.map((s) => evLink(s)).join(', ');
  return c.basis === 'map' ? 'from the project map, no event' : c.basis === 'rule' ? 'a fixed rule, no event' : 'no event: nothing recorded';
};
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function commandBlock(id: string, command: string, note: string): string {
  return `<div class="cmd"><code id="cmd-${esc(id)}">${esc(command)}</code><button type="button" class="copy" id="copy-${esc(id)}" data-copy-target="cmd-${esc(id)}">Copy command</button><span class="cmd__note">${esc(note)}</span></div>`;
}
const RUN_YOURSELF = 'Run this yourself in a terminal.';

function renderNext(m: FloorModel): string {
  const n = m.next;
  const hasPlaceholder = n.command !== null && /<[A-Za-z]+>/.test(n.command);
  return [
    `<section class="next${n.idle ? ' next--idle' : ''}" id="next" aria-labelledby="h-next">`,
    '<h2 id="h-next">What needs you next</h2>',
    n.idle ? '' : `<p class="next__owner">Whose turn: <strong>${esc(n.owner)}</strong></p>`,
    `<p class="next__sentence">${esc(n.sentence)}</p>`,
    n.command === null ? '' : commandBlock('next', n.command, hasPlaceholder ? `${RUN_YOURSELF} Replace the part in angle brackets with your own name.` : RUN_YOURSELF),
    `<p class="why"><strong>Why:</strong> ${esc(n.why)} <span>(${citeText(n.cite)})</span></p>`,
    '</section>',
  ].join('\n');
}

function renderWarnings(m: FloorModel): string {
  if (m.warnings.length === 0) return '';
  return `<section class="warnings" id="warnings" aria-labelledby="h-warnings"><h2 id="h-warnings">Things to know</h2><ul role="list">${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></section>`;
}

function renderBanner(m: FloorModel): string {
  const b = m.banner;
  const fact = (label: string, shape: IconShape, text: string, src: string): string =>
    `<li><p class="fact__label">${icon(shape)}<span>${esc(label)}</span></p><p class="fact__text">${text}</p>${src ? `<p class="fact__src">${src}</p>` : ''}</li>`;
  return [
    '<section class="banner" id="banner" aria-labelledby="h-banner">',
    '<h2 id="h-banner">Honest boundary banner</h2>',
    '<ul class="facts" role="list">',
    fact(b.boundary.headline, b.boundary.verified ? 'check' : 'triangle',
      `${b.boundary.reason ? `${esc(b.boundary.reason)}. ` : ''}${esc(b.boundary.detail)}`, `Source: ${citeText(b.boundary.cite)}`),
    fact('Gate 4 is not met', 'triangle', esc(b.gate4), 'Source: a fixed project rule (ADR-004), not read from the log.'),
    fact('Alpha: own repositories only', 'triangle', esc(b.alpha), 'Source: a fixed project rule (ADR-004), not read from the log.'),
    fact(b.plan.headline, b.plan.state === 'approved' ? 'check' : 'hourglass', esc(b.plan.detail), `Source: ${citeText(b.plan.cite)}`),
    fact(b.key.headline, b.key.state === 'recorded' ? 'check' : 'hourglass', esc(b.key.detail), `Source: ${citeText(b.key.cite)}`),
    fact(b.requirements.headline, b.requirements.state === 'approved' ? 'check' : b.requirements.state === 'not_used' ? 'ring' : 'hourglass', esc(b.requirements.detail), `Source: ${citeText(b.requirements.cite)}`),
    '</ul>',
    '</section>',
  ].join('\n');
}

function renderChip(c: CheckChip): string {
  const look = CHECK_LOOK[c.state];
  const label = `${esc(c.id)}: ${esc(c.word)}`;
  const seq = c.cite.seqs[0];
  return seq === undefined
    ? `<li><span class="chip tone-${look.tone}">${icon(look.icon)}<span>${label}</span></span></li>`
    : `<li><a class="chip tone-${look.tone}" href="#ev-${seq}">${icon(look.icon)}<span>${label}</span><span class="chip__ev">#${seq}</span></a></li>`;
}

const JUDGE_LOOK: Record<JudgeView['verdict'], { tone: Tone; icon: IconShape }> = {
  pass: { tone: 'pass', icon: 'check' }, fail: { tone: 'blocked', icon: 'cross' }, could_not_check: { tone: 'attention', icon: 'triangle' },
  stale: { tone: 'attention', icon: 'triangle' }, planned: { tone: 'idle', icon: 'ring' }, unavailable: { tone: 'attention', icon: 'triangle' },
};

/** One chip per judge check: the verdict word and nothing the hidden tests contain. A could_not_check is drawn as attention, never as a pass. */
function renderJudgeChip(j: JudgeView): string {
  const look = JUDGE_LOOK[j.verdict];
  const seq = j.cite.seqs[0];
  const label = `Hidden tests ${esc(j.checkId)}: ${esc(j.word)}`;
  return seq === undefined
    ? `<li><span class="chip tone-${look.tone}">${icon(look.icon)}<span>${label}</span></span></li>`
    : `<li><a class="chip tone-${look.tone}" href="#ev-${seq}">${icon(look.icon)}<span>${label}</span><span class="chip__ev">#${seq}</span></a></li>`;
}

function renderJudgeDetail(s: FloorSlice): string {
  if (!s.judge) return '';
  const rows = s.judge.map((j) => `<li><strong>${esc(j.checkId)}</strong>: ${esc(j.word)}${j.requirements.length ? `; requirements ${j.requirements.map(esc).join(', ')}` : ''}${
    j.reason ? `; reason ${esc(j.reason)}` : ''}${j.unmet.length ? `; not met ${j.unmet.map((u) => `${esc(u.requirementId)} (${esc(u.category)})`).join(', ')}` : ''} <span>(${citeText(j.cite)})</span></li>`);
  return `<div><p class="detail__h">Hidden-test judge</p><ul>${rows.join('')}</ul><p>The tests are hidden from the maker and are not shown here: only requirement ids, a verdict word and a fixed reason code.</p></div>`;
}

/** The packet's split, per slice: what ran and answered, and what did not. A failing check is under Checked and is still a failure. */
function renderProof(s: FloorSlice): string {
  const row = (l: ProofLine): string => `<li><strong>${esc(l.what)}</strong>: ${esc(l.result)} <span>(${citeText(l.cite)})</span></li>`;
  const list = (title: string, note: string, rows: ProofLine[], none: string): string =>
    `<div><p class="detail__h">${title}</p>${rows.length === 0 ? `<p>${none}</p>` : `<ul>${rows.map(row).join('')}</ul>`}<p>${note}</p></div>`;
  return list('Checked', '"Checked" means it ran on the current candidate and gave an answer. A failed check is listed here and still counts against the slice.', s.proof.checked, 'Nothing has run and answered on this candidate yet.')
    + list('Not checked', 'Blocked, stale, unavailable, not run, or could not check: none of these is a pass. The boundary and the requirements ledger are in the banner above.', s.proof.notChecked, 'No unchecked item is recorded for this slice.');
}

function renderDetails(s: FloorSlice): string {
  const attempts = s.attempts.length === 0
    ? '<p>No attempt has been recorded yet.</p>'
    : `<ol>${s.attempts.map((a) => `<li><strong>Attempt ${a.n}</strong>${a.head ? `, candidate <code>${esc(a.head)}</code>${a.captured !== null ? ` (${evLink(a.captured)})` : ''}` : ''}: ${
      a.receipts.length === 0 ? 'no receipts' : a.receipts.map((r) => `${esc(r.checkId)} ${esc(r.state)}${r.head ? ` on ${esc(r.head)}` : ''}${r.receiptId ? ` (receipt ${esc(r.receiptId)}, ${evLink(r.seq)})` : ` (${evLink(r.seq)})`}`).join('; ')
    }${a.checker ? `; checker ${esc(a.checker.verdict)} (${evLink(a.checker.seq)})` : ''}${a.repair ? `; repair requested with ${plural(a.repair.findings, 'finding')} (${evLink(a.repair.seq)})` : ''}</li>`).join('')}</ol>`;
  const k = s.checker;
  const findings = k.findings.length === 0
    ? `<p>${k.state === 'none' ? 'The checker has not run on this slice.' : `No findings recorded (verdict: ${esc(k.word)}).`}${k.blockedReason ? ` Blocked: ${esc(k.blockedReason)}.` : ''} <span>(${citeText(k.cite)})</span></p>`
    : `<ul>${k.findings.map((f) => `<li><strong>${esc(f.severity)} ${esc(f.id)}</strong>: ${esc(f.summary)}</li>`).join('')}</ul><p><span>(${citeText(k.cite)})</span></p>`;
  const pk = s.packet;
  const packet = pk === null
    ? '<p>No proof packet has been written for this slice.</p>'
    : `<p>${pk.exported ? 'Exported to' : 'Staged at'} <code>${esc(pk.path ?? 'unknown')}</code>${pk.files.length ? `; files: ${pk.files.map(esc).join(', ')}` : ''} <span>(${citeText(pk.cite)})</span></p>`;
  const facts = [
    `owner <strong>${esc(s.owner)}</strong>`,
    s.dependsOn.length ? `depends on ${s.dependsOn.map(esc).join(', ')}` : 'no dependencies',
    s.risk.size ? `declared size ${esc(s.risk.size)}` : '',
    s.risk.gates.length ? `gates: ${s.risk.gates.map(esc).join(', ')}` : 'no policy gates declared',
  ].filter(Boolean).join(' &middot; ');
  return [
    `<details id="details-${esc(s.domId)}">`,
    `<summary id="sum-${esc(s.domId)}">Attempts, receipts and findings</summary>`,
    '<div class="detail">',
    `<p>${facts}</p>`,
    renderProof(s),
    `<div><p class="detail__h">Attempts</p>${attempts}</div>`,
    renderJudgeDetail(s),
    `<div><p class="detail__h">Checker</p>${findings}</div>`,
    `<div><p class="detail__h">Packet</p>${packet}</div>`,
    '</div>',
    '</details>',
  ].join('');
}

function renderCard(s: FloorSlice, level: 3 | 4 = 4): string {
  const w = s.waitingOn;
  const k = s.checker;
  const counts = (['blocker', 'major', 'minor'] as const).filter((x) => k.counts[x] > 0).map((x) => plural(k.counts[x], x)).join(', ');
  return [
    `<article class="card tone-${s.tone}" id="${esc(s.domId)}" aria-labelledby="h-${esc(s.domId)}">`,
    `<h${level} class="card__title" id="h-${esc(s.domId)}"><span class="card__id">${esc(s.id)}</span><span>${esc(s.title)}</span></h${level}>`,
    `<p class="state">${icon(s.icon)}<span>${esc(s.word)}</span>${s.stateCite.seqs.length ? ` <span class="state__src">${s.stateCite.seqs.map((q) => evLink(q)).join(', ')}</span>` : ''}</p>`,
    `<p class="meta">${s.attempt.n === 0 ? 'Not attempted yet' : `Attempt <strong>${s.attempt.n} of ${s.attempt.max}</strong>`}${s.candidate.head ? ` &middot; candidate <code>${esc(s.candidate.head)}</code> ${citeText(s.candidate.cite)}` : ''}</p>`,
    s.covers ? `<ul class="chips" role="list" aria-label="Requirements covered by ${esc(s.id)}">${s.covers.map((id) => `<li><span class="chip tone-idle">${icon('dot')}<span>${esc(id)}</span></span></li>`).join('')}</ul>` : '',
    s.checks.length ? `<ul class="chips" role="list" aria-label="Check receipts for ${esc(s.id)}">${s.checks.map(renderChip).join('')}</ul>` : '',
    s.judge ? `<ul class="chips" role="list" aria-label="Hidden-test judge verdict for ${esc(s.id)}">${s.judge.map(renderJudgeChip).join('')}</ul>` : '',
    `<p class="meta">Checked <strong>${s.proof.checked.length}</strong> &middot; Not checked <strong>${s.proof.notChecked.length}</strong> (list under Attempts, receipts and findings)</p>`,
    s.context ? `<p class="meta">Context: ${s.context.packs.map((c) => `${esc(c.role)} ${c.bytes} of ${c.budget} bytes, ${c.omitted.length === 0 ? 'nothing omitted' : `omitted ${c.omitted.map(esc).join(', ')}`}`).join('; ')} (${citeText(s.context.cite)})</p>` : '',
    k.state === 'none' ? '' : `<p class="meta">Checker: <strong>${esc(k.word)}</strong>${counts ? ` (${esc(counts)})` : ''} ${k.cite.seqs.length ? `(${citeText(k.cite)})` : ''}</p>`,
    `<div class="waiting"><p><span class="waiting__label">Waiting on:</span> ${esc(w.text)} <span class="meta">(${citeText(w.cite)})</span></p>${
      w.command === null ? '' : commandBlock(s.domId, w.command, RUN_YOURSELF)}</div>`,
    renderDetails(s),
    '</article>',
  ].join('\n');
}

function renderLine(m: FloorModel): string {
  const bySlice = new Map(m.slices.map((s) => [s.id, s] as const));
  const noSlices = m.slices.length === 0;
  const stations = m.stations.map((st, i) => {
    const ids = m.lanes[st.id] ?? [];
    return [
      `<li class="station" id="station-${st.id}" role="listitem" aria-labelledby="st-${st.id}">`,
      `<h3 class="station__name" id="st-${st.id}"><span class="station__no" aria-hidden="true">${i + 1}</span><span>${esc(st.label)}</span><span class="station__count">${plural(ids.length, 'slice')}</span></h3>`,
      `<p class="station__blurb">${esc(st.blurb)}</p>`,
      ids.length === 0
        ? '<p class="station__empty">Nothing here.</p>'
        : `<ul class="cards" role="list">${ids.map((id) => `<li>${renderCard(bySlice.get(id)!)}</li>`).join('')}</ul>`,
      '</li>',
    ].join('');
  });
  const unplaced = m.unplaced.length === 0 ? '' : [
    '<section class="unplaced" id="unplaced" aria-labelledby="h-unplaced">',
    '<h2 id="h-unplaced">Unplaced</h2>',
    '<p>These slices are shown here, not hidden, because this version of the floor could not place them at a station. Each says why.</p>',
    `<ul class="cards" role="list">${m.unplaced.map((u) => `<li>${renderCard(bySlice.get(u.id)!, 3)}<p class="meta">Why unplaced: ${esc(u.reason)}</p></li>`).join('')}</ul>`,
    '</section>',
  ].join('\n');
  return [
    '<section id="line" aria-labelledby="h-line">',
    '<h2 id="h-line">The line, left to right</h2>',
    noSlices ? `<div class="empty"><p>No slices yet, so every station is empty. A slice appears here once the project map lists it.</p>${commandBlock('start', 'arcfactory start "<your goal>"', `${RUN_YOURSELF} Put your own goal between the quotes.`)}</div>` : '',
    `<ol class="line" role="list" aria-label="The eight stations, in order">${stations.join('')}</ol>`,
    unplaced,
    '</section>',
  ].join('\n');
}

function renderLog(m: FloorModel): string {
  const items = m.log.map((l) => `<li id="ev-${l.seq}"><span class="log__seq">#${l.seq}</span><code>${esc(l.type)}</code><time datetime="${esc(l.ts)}">${esc(l.ts)}</time><span class="log__note">${
    [l.sliceId ? `slice ${esc(l.sliceId)}` : 'project-wide', l.attempt !== null ? `attempt ${l.attempt}` : ''].filter(Boolean).join(', ')}</span></li>`);
  return [
    '<section id="log" aria-labelledby="h-log">',
    '<h2 id="h-log">Log: the events cited on this page</h2>',
    `<p class="meta">Every claim above links here. ${plural(m.log.length, 'event')} of ${plural(m.events.count, 'event')} in the run log ${m.log.length === 1 ? 'is' : 'are'} cited; the rest say nothing on this page. Claims marked "no event" come from the project map or from nothing having been recorded.</p>`,
    items.length === 0 ? '<p>No event is cited: the run log is empty or nothing on this page rests on it.</p>' : `<ul class="log" role="list">${items.join('')}</ul>`,
    '</section>',
  ].join('\n');
}

function renderFooter(m: FloorModel, mode: FloorMode): string {
  return [
    '<footer aria-label="About this page">',
    `<p>Generated from ${plural(m.events.count, 'event')} (digest ${esc(m.events.digest.slice(0, 16))}) at ${esc(m.generatedAt)}; this page cannot change anything.</p>`,
    mode === 'static'
      ? '<p>This is a static snapshot. It does not update: run <code>arcfactory floor</code> again for a new one.</p>'
      : '<p>This is a live, read-only view of the run log on this machine. It updates when the log changes.</p>',
    '<p>Derived, never authoritative: every statement comes from the event log and signed records of this project, and there is no other store. A snapshot contains local paths and text from the log; read it before you share it.</p>',
    '</footer>',
  ].join('\n');
}

/** The swappable region: `<main>` and the `<footer>` that states what it was generated from (both change when the log does). */
export function renderFloorFragment(m: FloorModel, opts: { mode?: FloorMode } = {}): string {
  return [
    `<main id="main" tabindex="-1" aria-label="Factory floor for ${esc(m.projectId)}">`,
    m.simulated.on ? `<p class="sim">${esc(m.simulated.text)}</p>` : '',
    renderNext(m), renderWarnings(m), renderBanner(m), renderLine(m), renderLog(m),
    '</main>',
    renderFooter(m, opts.mode ?? 'live'),
  ].join('\n');
}

export function renderFloorPage(m: FloorModel, opts: PageOptions): string {
  const live = opts.mode === 'live';
  const script = live ? LIVE_SCRIPT : STATIC_SCRIPT;
  const csp = contentSecurityPolicy(opts.mode);
  return [
    '<!doctype html>',
    `<html lang="en" data-floor-mode="${live ? 'live' : 'static'}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    `<meta name="generator" content="${GENERATOR}">`,
    '<meta name="referrer" content="no-referrer">',
    `<title>Factory floor: ${esc(m.projectId)}</title>`,
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    '<a class="skip" href="#main">Skip to the factory line</a>',
    '<header class="top" aria-label="Project">',
    '<p class="brand"><b>arc</b>Factory &middot; factory floor</p>',
    `<h1>${esc(m.projectId)}</h1>`,
    live
      ? `<p class="pill tone-idle" id="live-status" data-state="paused" role="status">${icon('dot')}<span>Connecting to the live view</span></p>`
      : `<p class="pill tone-idle" id="live-status">${icon('ring')}<span>Static snapshot: does not update</span></p>`,
    m.outcome ? `<p class="outcome">Outcome: ${esc(m.outcome)}</p>` : '<p class="outcome">No project map yet, so there is no stated outcome.</p>',
    '</header>',
    '<nav class="jump" aria-label="Jump to a section"><ul role="list"><li><a href="#next">What needs you</a></li><li><a href="#banner">Honest banner</a></li><li><a href="#line">The line</a></li><li><a href="#log">Log</a></li></ul></nav>',
    '<p id="copy-status" class="vh" role="status"></p>',
    renderFloorFragment(m, { mode: opts.mode }),
    `<script>${script}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export { UNPLACED };
