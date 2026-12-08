// The one style block. Colours come only from tokens.ts (as custom properties); everything else is layout and type. No web fonts, no images,
// no `style=` attributes anywhere in the markup (a strict style-src hash would refuse them).
import { DARK, LIGHT, TOKEN_NAMES } from './tokens.ts';
import type { Palette } from './tokens.ts';

const kebab = (s: string): string => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const vars = (p: Palette, indent: string): string => TOKEN_NAMES.map((t) => `${indent}--${kebab(t)}: ${p[t]};`).join('\n');

const TONES = ['pass', 'attention', 'blocked', 'waiting', 'active', 'idle'] as const;
const toneRules = TONES.map((t) => `.tone-${t} { --tone: var(--${t}-ink); --tone-soft: var(--${t}-soft); }`).join('\n');

export const CSS = `:root {
  color-scheme: light dark;
${vars(LIGHT, '  ')}
  --serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, "Times New Roman", serif;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --gap: clamp(0.75rem, 1.2vw, 1.25rem);
  --edge: 0.375rem;
}
@media (prefers-color-scheme: dark) {
  :root {
${vars(DARK, '    ')}
  }
}
@media (prefers-contrast: more) {
  :root { --edge: 0.5rem; }
  .card, .next, .chip, .state, code, .facts > li { border-width: 2px; }
}
${toneRules}
*, *::before, *::after { box-sizing: border-box; }
html { font-size: 100%; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.55 var(--sans); overflow-wrap: break-word; }
h1, h2, h3, h4, p, ul, ol, dl, dd { margin: 0; }
ul, ol { padding: 0; list-style: none; }
a { color: var(--accent); text-underline-offset: 0.18em; text-decoration-thickness: 0.08em; }
a:hover { text-decoration-thickness: 0.16em; }
code { font: 0.9375rem/1.4 var(--mono); background: var(--surface-alt); color: var(--ink); border: 1px solid var(--line); border-radius: 0.375rem; padding: 0.1rem 0.4rem; overflow-wrap: anywhere; user-select: all; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 0.25rem; }
.banner :focus-visible { outline-color: var(--banner-focus); }
.vh { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.skip { position: absolute; left: 0.75rem; top: -4rem; z-index: 10; background: var(--accent); color: var(--accent-ink); padding: 0.6rem 1rem; border-radius: 0.5rem; font-weight: 600; }
.skip:focus { top: 0.75rem; }

/* header */
.top { max-width: 100rem; margin: 0 auto; padding: clamp(1rem, 2.5vw, 2rem) clamp(1rem, 3vw, 2.5rem) 0; display: grid; gap: 0.25rem 1.5rem; grid-template-columns: minmax(0, 1fr) auto; align-items: end; }
.brand { grid-column: 1 / -1; font-size: 0.8125rem; letter-spacing: 0.12em; text-transform: uppercase; font-weight: 700; color: var(--ink-muted); }
.brand b { color: var(--accent); font-weight: 800; }
@media (max-width: 40rem) { .top { grid-template-columns: minmax(0, 1fr); } .pill { width: fit-content; } }
h1 { font: 700 clamp(1.75rem, 1.1rem + 2.4vw, 2.75rem)/1.1 var(--serif); letter-spacing: -0.01em; overflow-wrap: anywhere; }
.outcome { grid-column: 1 / -1; color: var(--ink-muted); max-width: 68ch; }
.pill { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 1.75rem; padding: 0.15rem 0.7rem; border-radius: 999px; font-size: 0.875rem; font-weight: 600; background: var(--tone-soft); color: var(--tone); border: 1px solid var(--tone); }
.pill[data-state="live"] { --tone: var(--pass-ink); --tone-soft: var(--pass-soft); }
.pill[data-state="paused"] { --tone: var(--attention-ink); --tone-soft: var(--attention-soft); }
.pill svg, .state svg, .chip svg { flex: none; width: 1em; height: 1em; }
main { display: block; max-width: 100rem; margin: 0 auto; padding: clamp(1rem, 2vw, 1.5rem) clamp(1rem, 3vw, 2.5rem) 2.5rem; scroll-margin-top: 1rem; }
main:focus { outline: none; }
main > section { margin-top: clamp(1.25rem, 2.5vw, 2rem); }
main > section:first-child { margin-top: 0; }
h2 { font: 700 1.1875rem/1.25 var(--serif); letter-spacing: 0.005em; margin-bottom: 0.75rem; }

/* the one next action */
.next { background: var(--surface); border: 1px solid var(--line); border-left: 0.5rem solid var(--accent); border-radius: 0.75rem; padding: clamp(1rem, 2vw, 1.5rem); display: grid; gap: 0.6rem; }
.next h2 { margin: 0; color: var(--ink-muted); font: 700 0.8125rem/1.2 var(--sans); letter-spacing: 0.12em; text-transform: uppercase; }
.next > * { min-width: 0; overflow-wrap: anywhere; }
.next__owner { color: var(--ink-muted); font-size: 0.9375rem; }
.next__sentence { font: 600 clamp(1.125rem, 0.9rem + 0.9vw, 1.5rem)/1.35 var(--serif); max-width: 62ch; }
.next--idle { border-left-color: var(--line); }
.cmd { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; }
.cmd code { font-size: 1rem; padding: 0.4rem 0.7rem; }
.cmd__note { color: var(--ink-muted); font-size: 0.875rem; }
.waiting .cmd__note { font-size: 0.75rem; }
.copy { font: 600 0.9375rem/1 var(--sans); min-height: 2.25rem; min-width: 2.25rem; padding: 0.5rem 0.9rem; border-radius: 0.5rem; border: 2px solid var(--accent); background: var(--accent); color: var(--accent-ink); cursor: pointer; }
.copy:hover { background: var(--accent-soft); color: var(--accent-soft-ink); }
.why { color: var(--ink-muted); font-size: 0.9375rem; max-width: 70ch; }

.warnings { background: var(--attention-soft); color: var(--attention-ink); border: 1px solid var(--attention-ink); border-radius: 0.75rem; padding: 0.75rem 1rem; }
.warnings h2 { color: var(--attention-ink); margin-bottom: 0.4rem; }
.warnings li { margin-top: 0.25rem; }
/* the honest banner: always visible, never collapsible */
.banner { background: var(--banner-bg); color: var(--banner-ink); border-radius: 0.75rem; padding: clamp(0.9rem, 2vw, 1.25rem); }
.banner h2 { color: var(--banner-ink); font: 700 0.8125rem/1.2 var(--sans); letter-spacing: 0.12em; text-transform: uppercase; margin-bottom: 0.75rem; }
.banner a { color: var(--banner-ink); }
.facts { display: grid; gap: 0.75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); }
.facts > li { padding: 0.75rem 0.9rem; border-radius: 0.5rem; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--banner-ink) 38%, transparent); display: grid; gap: 0.25rem; align-content: start; }
.fact__label { display: flex; align-items: center; gap: 0.45rem; font-weight: 700; }
.fact__label svg { flex: none; width: 1.05em; height: 1.05em; }
.fact__text { font-size: 0.9375rem; }
.fact__src { font-size: 0.8125rem; }
.sim { margin: 0 0 1rem; padding: 0.6rem 0.9rem; border-radius: 0.5rem; background: var(--banner-ink); color: var(--banner-bg); font-weight: 700; }

/* the line */
.line { display: grid; gap: var(--gap); grid-template-columns: minmax(0, 1fr); counter-reset: st; }
.station { position: relative; padding-left: 2.5rem; min-width: 0; }
.station::before { content: ""; position: absolute; left: 0.9rem; top: 1.9rem; bottom: calc(-1 * var(--gap)); width: 0.3125rem; background: repeating-linear-gradient(to bottom, var(--line) 0 0.5rem, transparent 0.5rem 0.8rem); }
.station:last-child::before { display: none; }
.station__name { display: flex; align-items: center; flex-wrap: wrap; gap: 0.15rem 0.5rem; font: 700 1.0625rem/1.2 var(--serif); margin: 0; min-height: 1.9rem; }
.station__no { position: absolute; left: 0; top: 0; width: 1.9rem; height: 1.9rem; border-radius: 50%; display: grid; place-items: center; background: var(--accent); color: var(--accent-ink); font: 700 0.875rem/1 var(--sans); }
.station__count { font: 600 0.8125rem/1 var(--sans); color: var(--ink-muted); }
.station__blurb { color: var(--ink-muted); font-size: 0.8125rem; line-height: 1.35; margin: 0.15rem 0 0.6rem; }
.station__empty { border: 2px dashed var(--line); border-radius: 0.6rem; padding: 0.5rem 0.75rem; color: var(--ink-muted); font-size: 0.875rem; }
.cards { display: grid; gap: 0.75rem; grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr)); }
.cards > li { min-width: 0; }
@media (min-width: 56rem) {
  .line { grid-template-columns: repeat(4, minmax(0, 1fr)); row-gap: 1.75rem; }
  .station { padding: 0; }
  .station::before { left: 1.9rem; right: calc(-1 * var(--gap)); top: 0.8rem; bottom: auto; width: auto; height: 0.3125rem; background: repeating-linear-gradient(to right, var(--line) 0 0.5rem, transparent 0.5rem 0.8rem); }
  .station:nth-child(4n)::before { right: 0; background: none; }
  .station:last-child::before { display: block; background: none; }
  .station__name { display: block; padding-top: 2.5rem; min-height: 0; }
  .station__count { display: block; margin-top: 0.2rem; }
  .station__blurb { min-height: 3.9em; margin-top: 0.3rem; }
  .cards { grid-template-columns: minmax(0, 1fr); }
}
@media (min-width: 112rem) {
  .line { grid-template-columns: repeat(8, minmax(0, 1fr)); }
  .station:nth-child(4n)::before { right: calc(-1 * var(--gap)); background: repeating-linear-gradient(to right, var(--line) 0 0.5rem, transparent 0.5rem 0.8rem); }
  .station:last-child::before { background: none; }
}

/* a slice card */
.card { background: var(--surface); border: 1px solid var(--line); border-left: var(--edge) solid var(--tone); border-radius: 0.6rem; padding: 0.7rem 0.8rem 0.75rem; display: grid; gap: 0.5rem; min-width: 0; }
.card__title { font: 700 1rem/1.3 var(--sans); display: flex; flex-wrap: wrap; gap: 0.1rem 0.5rem; align-items: baseline; }
.card__id { font: 700 0.8125rem/1.3 var(--mono); color: var(--ink-muted); background: var(--surface-alt); border: 1px solid var(--line); border-radius: 0.3rem; padding: 0 0.35rem; }
.state > span { min-width: 0; }
.state { display: flex; flex-wrap: wrap; align-items: center; gap: 0.1rem 0.4rem; width: fit-content; max-width: 100%; padding: 0.15rem 0.6rem; min-height: 1.75rem; border-radius: 0.5rem; background: var(--tone-soft); color: var(--tone); border: 1px solid var(--tone); font-size: 0.875rem; font-weight: 700; }
.state a { color: inherit; font-weight: 600; font-size: 0.8125rem; }
.meta { color: var(--ink-muted); font-size: 0.8125rem; }
.meta strong { color: var(--ink); }
.chips { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.chip { display: inline-flex; align-items: center; gap: 0.3rem; min-height: 1.75rem; padding: 0.1rem 0.55rem; border-radius: 0.4rem; background: var(--tone-soft); color: var(--tone); border: 1px solid var(--tone); font-size: 0.8125rem; font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
a.chip:hover { text-decoration: underline; }
.chip__ev { font-weight: 500; white-space: nowrap; }
.waiting { font-size: 0.875rem; display: grid; gap: 0.4rem; }
.waiting__label { font-weight: 700; }
.waiting .cmd code { font-size: 0.8125rem; }
.waiting .copy { min-height: 1.75rem; font-size: 0.8125rem; padding: 0.3rem 0.6rem; }
details { border-top: 1px solid var(--line); padding-top: 0.4rem; }
summary { cursor: pointer; font-weight: 600; font-size: 0.875rem; color: var(--accent); min-height: 1.75rem; display: flex; align-items: center; }
details[open] summary { margin-bottom: 0.4rem; }
.detail { display: grid; gap: 0.6rem; font-size: 0.875rem; }
.detail__h { font-weight: 700; color: var(--ink); }
.detail ul, .detail ol { display: grid; gap: 0.3rem; }
.detail li { color: var(--ink-muted); }
.detail li strong { color: var(--ink); }
.unplaced { border: 2px dashed var(--line); border-radius: 0.75rem; padding: 0.9rem 1rem; }
.unplaced > p { color: var(--ink-muted); font-size: 0.9375rem; margin-bottom: 0.6rem; }
.empty { background: var(--surface-alt); border: 1px solid var(--line); border-radius: 0.75rem; padding: 0.9rem 1rem; margin-bottom: var(--gap); display: grid; gap: 0.5rem; }

/* the log */
.log { display: grid; gap: 0.25rem; }
.log li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.1rem 0.75rem; padding: 0.35rem 0.7rem; background: var(--surface-alt); border-radius: 0.4rem; scroll-margin-top: 1rem; font-size: 0.9375rem; }
.log li:target { outline: 3px solid var(--focus); outline-offset: 1px; }
.log__seq { font: 700 0.9375rem/1.4 var(--mono); min-width: 3.5rem; }
.log__note { color: var(--ink-muted); }
footer { max-width: 100rem; margin: 0 auto; padding: 1rem clamp(1rem, 3vw, 2.5rem) 2.5rem; color: var(--ink-muted); font-size: 0.875rem; display: grid; gap: 0.35rem; border-top: 1px solid var(--line); }
footer p { max-width: 80ch; }
nav.jump { max-width: 100rem; margin: 0 auto; padding: 0.75rem clamp(1rem, 3vw, 2.5rem) 0; }
nav.jump ul { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
nav.jump a { display: inline-flex; align-items: center; min-height: 1.75rem; font-size: 0.9375rem; font-weight: 600; }

@media (prefers-reduced-motion: no-preference) {
  .tone-active .state svg, .pill[data-state="live"] svg { animation: beat 2.4s ease-in-out infinite; }
  @keyframes beat { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.55; transform: scale(0.82); } }
  .copy { transition: background-color 0.15s, color 0.15s; }
}
@media (forced-colors: active) {
  .card { border: 1px solid CanvasText; border-left: 0.5rem solid CanvasText; }
  .state, .chip, .pill, code, .next, .facts > li, .copy, .station__no, .sim { border: 1px solid CanvasText; forced-color-adjust: auto; }
  .banner { border: 2px solid CanvasText; }
  .copy { background: ButtonFace; color: ButtonText; }
  a { color: LinkText; }
  :focus-visible { outline-color: Highlight; }
}
@media print { .skip, .copy, nav.jump { display: none; } body { background: #fff; color: #000; } .card { break-inside: avoid; } }
`;
