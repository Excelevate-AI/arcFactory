import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildFloorModel } from '../../src/floor/model.ts';
import type { FloorInputs, FloorModel } from '../../src/floor/model.ts';
import { contentSecurityPolicy, esc, renderFloorFragment, renderFloorPage } from '../../src/floor/render.ts';
import { accessibleName, all, parseHtml, textOf, walk } from './html.ts';
import type { El } from './html.ts';
import { everyStateLog, fullMap, NOW, policy } from './fixtures.ts';

const full = (over: Partial<FloorInputs> = {}): FloorModel => buildFloorModel({
  policy, map: fullMap(), events: everyStateLog(), now: NOW, approvalKey: { state: 'recorded', fingerprint: 'ab12cd34ef56ab12', createdAt: NOW }, ...over,
});
const empty = (): FloorModel => buildFloorModel({ policy, map: null, events: [], now: NOW });
const parse = (html: string) => {
  const p = parseHtml(html);
  assert.deepEqual(p.errors, [], 'the markup is well formed');
  return p;
};
const MODES = ['static', 'live'] as const;

test('esc makes control, ANSI and bidi characters visible and escapes every HTML metacharacter', () => {
  assert.equal(esc('<a href="x" onclick=\'y\'>&`'), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#96;');
  const out = esc('a\u001b[31mred\u001b[0m‮b\u0000c\nd');
  assert.equal(/[\u0000-\u001f‮]/.test(out), false);
  assert.match(out, /\\x1b\[31mred/);
  assert.match(out, /\\u202e/);
});

test('the same model gives the same bytes, in both modes and as a fragment', () => {
  for (const mode of MODES) assert.equal(renderFloorPage(full(), { mode }), renderFloorPage(full(), { mode }));
  assert.equal(renderFloorFragment(full()), renderFloorFragment(full()));
  assert.notEqual(renderFloorPage(full(), { mode: 'static' }), renderFloorPage(full(), { mode: 'live' }));
});

test('a full page is a well-formed document and the fragment is exactly its main and footer', () => {
  for (const mode of MODES) {
    const html = renderFloorPage(full(), { mode });
    const p = parse(html);
    assert.match(p.doctype!, /doctype html/i);
    assert.ok(html.includes(renderFloorFragment(full(), { mode })), 'the page embeds the fragment unchanged');
  }
  const frag = parse(renderFloorFragment(full()));
  assert.deepEqual(frag.root.children.filter((c): c is El => typeof c !== 'string').map((c) => c.tag), ['main', 'footer']);
});

test('read-only: no form, no method, no action, no inline handler, no style attribute, no mutating fetch', () => {
  for (const mode of MODES) {
    const html = renderFloorPage(full(), { mode });
    const { root } = parse(html);
    assert.deepEqual(all(root, 'form'), []);
    for (const tag of ['input', 'textarea', 'select', 'iframe', 'object', 'embed', 'img', 'link', 'a'] as const) {
      if (tag === 'a') continue;
      assert.deepEqual(all(root, tag).map((e) => e.tag), [], `no <${tag}>`);
    }
    const names = new Set(all(root).flatMap((e) => e.attrNames));
    for (const n of names) {
      assert.equal(/^on/.test(n), false, `handler attribute ${n}`);
      assert.notEqual(n, 'method'); assert.notEqual(n, 'action'); assert.notEqual(n, 'formaction'); assert.notEqual(n, 'style'); assert.notEqual(n, 'src'); assert.notEqual(n, 'srcset');
    }
    for (const b of all(root, 'button')) assert.equal(b.attrs['type'], 'button', 'every button is type=button');
    const script = textOf(all(root, 'script')[0]!, new Set());
    assert.equal(/method\s*:/i.test(script), false);
    assert.equal(/\b(POST|PUT|DELETE|PATCH)\b/.test(script), false);
    assert.equal(/XMLHttpRequest|sendBeacon|WebSocket/.test(script), false);
    for (const m of script.matchAll(/fetch\(([^)]*)\)/g)) assert.match(m[1]!, /^"\/fragment", \{ credentials: "same-origin", cache: "no-store" \}$/, 'the only fetch is a GET of /fragment');
  }
  assert.equal(/fetch\(/.test(renderFloorPage(full(), { mode: 'static' })), false, 'the static page does not fetch at all');
});

test('every button only copies: its target is a code element and its label says what it does', () => {
  const { root } = parse(renderFloorPage(full(), { mode: 'static' }));
  const byId = new Map(all(root).filter((e) => e.attrs['id']).map((e) => [e.attrs['id']!, e]));
  const buttons = all(root, 'button');
  assert.ok(buttons.length >= 5);
  for (const b of buttons) {
    assert.equal(b.attrs['data-copy-target'] !== undefined, true);
    assert.equal(byId.get(b.attrs['data-copy-target']!)?.tag, 'code', 'the command is always on the page as selectable text');
    assert.equal(textOf(b), 'Copy command');
  }
  assert.match(textOf(root), /Run this yourself in a terminal\./);
});

test('self-contained: no external URL, no src, no href that leaves the page', () => {
  for (const mode of MODES) {
    const html = renderFloorPage(full(), { mode });
    assert.equal(/https?:\/\//i.test(html), false, 'no http(s) URL anywhere');
    assert.equal(/\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(html.replace(/<style>[\s\S]*?<\/style>/, '')), false);
    assert.equal(/url\(|@import|@font-face/i.test(html), false, 'no CSS fetch');
    const { root } = parse(html);
    for (const a of all(root, 'a')) assert.match(a.attrs['href'] ?? '', /^#[A-Za-z0-9_-]+$/);
  }
});

test('the CSP is strict: default-src none, hashed style and script, no unsafe-*, no form or base escape', () => {
  for (const mode of MODES) {
    const html = renderFloorPage(full(), { mode });
    const { root } = parse(html);
    const meta = all(root, 'meta').find((m) => m.attrs['http-equiv']?.toLowerCase() === 'content-security-policy')!;
    const csp = meta.attrs['content']!;
    assert.equal(csp, contentSecurityPolicy(mode));
    assert.match(csp, /(^|; )default-src 'none'(;|$)/);
    assert.match(csp, /form-action 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /img-src 'none'/);
    assert.equal(/unsafe-|\*|data:|blob:|https?:/.test(csp), false);
    assert.match(csp, mode === 'live' ? /connect-src 'self'/ : /connect-src 'none'/);
    const style = textOf(all(root, 'style')[0]!, new Set());
    const script = textOf(all(root, 'script')[0]!, new Set());
    assert.equal(all(root, 'style').length, 1);
    assert.equal(all(root, 'script').length, 1);
    const h = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
    assert.ok(csp.includes(`style-src ${h(style)}`), 'the style block matches its hash');
    assert.ok(csp.includes(`script-src ${h(script)}`), 'the script block matches its hash');
  }
});

test('the session token is never written into the page', () => {
  const token = 'tok-0123456789abcdef0123456789abcdef';
  const html = renderFloorPage(full(), { mode: 'live', token });
  assert.equal(html.includes(token), false);
  assert.equal(html, renderFloorPage(full(), { mode: 'live' }));
});

test('the live client script keeps open details, scroll and focus, falls back to polling, and labels its state in words', () => {
  const live = renderFloorPage(full(), { mode: 'live' });
  assert.match(live, /new EventSource\("\/events"\)/);
  assert.match(live, /fetch\("\/fragment"/);
  assert.match(live, /setInterval\(refresh, 3000\)/);
  assert.match(live, /ds\[i\]\.open/);
  assert.match(live, /scrollTo\(x, y\)/);
  assert.match(live, /document\.activeElement/);
  assert.match(live, /Live: updates when the log changes/);
  assert.match(live, /Paused: checking again every 3 seconds/);
  const st = renderFloorPage(full(), { mode: 'static' });
  assert.equal(/EventSource/.test(st), false);
  assert.match(st, /Static snapshot: does not update/);
});

// ---- accessibility, structurally

test('structure: lang, one h1, skip link, labelled landmarks, heading order, unique ids, valid targets', () => {
  for (const model of [full(), empty()]) for (const mode of MODES) {
    const { root } = parse(renderFloorPage(model, { mode }));
    const html = all(root, 'html')[0]!;
    assert.equal(html.attrs['lang'], 'en');
    assert.equal(all(root, 'h1').length, 1);
    const ids = all(root).map((e) => e.attrs['id']).filter((x): x is string => x !== undefined);
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], 'ids are unique');
    const byId = new Map(all(root).filter((e) => e.attrs['id']).map((e) => [e.attrs['id']!, e]));
    const skip = all(root, 'a')[0]!;
    assert.equal(skip.attrs['class'], 'skip');
    assert.equal(skip.attrs['href'], '#main');
    assert.equal(byId.get('main')?.tag, 'main');
    for (const e of all(root)) {
      for (const ref of (e.attrs['aria-labelledby'] ?? '').split(/\s+/).filter(Boolean)) assert.ok(byId.has(ref), `aria-labelledby ${ref}`);
      if (e.tag === 'a') { const h = e.attrs['href']!; if (h.startsWith('#')) assert.ok(byId.has(h.slice(1)), `href ${h} has a target`); }
      if (e.attrs['data-copy-target']) assert.ok(byId.has(e.attrs['data-copy-target']));
      const ti = e.attrs['tabindex']; if (ti !== undefined) assert.ok(Number(ti) <= 0, 'no positive tabindex');
    }
    // landmarks: header, nav, main, footer, each with an accessible name
    for (const tag of ['header', 'nav', 'main', 'footer']) {
      const els = all(root, tag);
      assert.equal(els.length, 1, tag);
      assert.notEqual(accessibleName(els[0]!, byId), '', `${tag} has a name`);
      assert.ok(els[0]!.attrs['aria-label'] || els[0]!.attrs['aria-labelledby'], `${tag} is labelled`);
    }
    for (const s of all(root, 'section')) assert.ok(s.attrs['aria-labelledby'], `section ${s.attrs['id']} is labelled`);
    // headings never skip down more than one level
    let prev = 0;
    for (const h of all(root).filter((e) => /^h[1-6]$/.test(e.tag))) {
      const lvl = Number(h.tag[1]);
      assert.ok(lvl <= prev + 1, `heading ${h.tag} "${textOf(h).slice(0, 30)}" follows h${prev}`);
      assert.notEqual(textOf(h).trim(), '');
      prev = lvl;
    }
    // every control has an accessible name; every details has a summary; every svg is decorative
    for (const e of all(root).filter((x) => x.tag === 'button' || x.tag === 'a')) assert.notEqual(accessibleName(e, byId), '', `${e.tag} has a name`);
    for (const d of all(root, 'details')) assert.equal(d.children.filter((c): c is El => typeof c !== 'string' && c.tag === 'summary').length, 1);
    for (const sv of all(root, 'svg')) { assert.equal(sv.attrs['aria-hidden'], 'true'); assert.equal(sv.attrs['focusable'], 'false'); }
    for (const e of all(root).filter((x) => x.tag === 'summary')) assert.notEqual(textOf(e).trim(), '');
    for (const t of all(root, 'time')) assert.ok(Number.isFinite(Date.parse(t.attrs['datetime']!)));
  }
});

test('native controls only: no role that fakes a control, no div or span with a click role', () => {
  const { root } = parse(renderFloorPage(full(), { mode: 'live' }));
  const roles = new Set(all(root).map((e) => e.attrs['role']).filter((r): r is string => r !== undefined));
  for (const r of roles) assert.ok(['list', 'listitem', 'status'].includes(r), `role ${r}`);
  assert.deepEqual(all(root).filter((e) => e.attrs['tabindex'] !== undefined).map((e) => e.tag), ['main']);
});

test('status is never conveyed by colour alone: every state, chip and banner fact has a word and a decorative shape', () => {
  const { root } = parse(renderFloorPage(full(), { mode: 'static' }));
  for (const el of all(root).filter((e) => (e.attrs['class'] ?? '').split(' ').some((c) => c === 'state' || c === 'chip'))) {
    assert.equal(all(el, 'svg').length, 1, `${el.attrs['class']} has one shape`);
    assert.ok(textOf(el).replace(/\s+/g, '').length > 2, 'and words');
  }
  const model = full();
  for (const s of model.slices) assert.notEqual(s.word, '');
  const words = new Set(model.slices.map((s) => s.word));
  assert.ok(words.size >= 12, 'distinct words for distinct states');
});

test('the CSS honours the user: reduced motion, colour scheme, contrast, forced colours, focus, no horizontal scroll helpers', () => {
  const css = textOf(all(parse(renderFloorPage(full(), { mode: 'static' })).root, 'style')[0]!, new Set());
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)/);
  assert.equal(/animation/.test(css.replace(/@media \(prefers-reduced-motion: no-preference\)[\s\S]*?\n}\n/, '')), false, 'animation exists only under no-preference');
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /@media \(prefers-contrast: more\)/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(css, /:focus-visible \{ outline: 3px solid/);
  assert.match(css, /color-scheme: light dark/);
  assert.equal(/font-size:\s*\d+px/.test(css), false, 'sizes are relative so text resizes');
  assert.equal(/@import|url\(/.test(css), false);
});

// ---- hostile text

const EVIL = '"><script>alert(1)</script><img src=x onerror=alert(2)> \' onmouseover=alert(3) javascript:alert(4) \u001b[31mANSI\u001b[0m ‮RTL⁦ &amp; ';

function hostileModel(): FloorModel {
  const map = fullMap();
  map.outcome = `outcome ${EVIL}`;
  map.slices[0]!.id = `S1${EVIL}`;
  map.slices[0]!.title = `title ${EVIL}`;
  map.slices[0]!.owner = `owner ${EVIL}`;
  map.slices[0]!.dependsOn = [];
  map.slices[1]!.dependsOn = [`S1${EVIL}`];
  const events = everyStateLog().map((e) => (e.sliceId === 'S1' ? { ...e, sliceId: `S1${EVIL}` } : e));
  const bump = (type: string, data: Record<string, unknown>) => events.push({ seq: events.length + 1, ts: '2026-12-06T10:00:00.000Z', type: type as 'note', runId: 'run-S12', sliceId: 'S12', attempt: 1, data });
  bump('checker.result', { verdict: 'fail', candidateHead: `${(12).toString(16).padStart(7, '0')}${'a'.repeat(33)}`, blockedReason: EVIL, findings: [{ id: `F${EVIL}`, severity: 'blocker', summary: EVIL }] });
  bump('decision.queued', { id: 'd-evil', question: EVIL, owner: EVIL });
  bump('packet.generated', { dir: `/tmp/${EVIL}`, head: 'x', files: [{ path: EVIL }] });
  const pol = { ...policy, projectId: `proj ${EVIL}`, checks: policy.checks.map((c, i) => (i === 0 ? { ...c, id: `unit${EVIL}` } : c)) };
  map.slices.forEach((s) => { s.checkIds = [`unit${EVIL}`, 'lint']; });
  return buildFloorModel({ policy: pol, map, events, now: NOW, approvalKey: { state: 'unreadable', reason: EVIL } });
}

const ATTRS = new Set(['lang', 'data-floor-mode', 'charset', 'http-equiv', 'content', 'name', 'class', 'id', 'href', 'aria-label', 'aria-labelledby', 'aria-hidden', 'role', 'type', 'tabindex',
  'data-copy-target', 'data-state', 'viewbox', 'focusable', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'cx', 'cy', 'r', 'datetime']);

test('hostile project text is escaped in every field: nothing breaks out of an element or an attribute', () => {
  for (const mode of MODES) {
    const html = renderFloorPage(hostileModel(), { mode });
    const { root, errors } = parseHtml(html);
    assert.deepEqual(errors, []);
    assert.equal(all(root, 'script').length, 1, 'only our own script');
    assert.equal(all(root, 'img').length, 0);
    for (const e of all(root)) for (const n of e.attrNames) assert.ok(ATTRS.has(n), `unexpected attribute ${n} on <${e.tag}> (a breakout would create one)`);
    for (const a of all(root, 'a')) assert.match(a.attrs['href']!, /^#[A-Za-z0-9_-]+$/);
    assert.equal(/[\u001b‮⁦]/.test(html.replace(/<style>[\s\S]*?<\/style>/, '')), false, 'no raw ANSI or bidi control reaches the page');
    // text really is shown, as text
    const visible = textOf(root);
    assert.match(visible, /<script>alert\(1\)<\/script>/);
    assert.match(visible, /\\x1b\[31mANSI/);
    for (const el of all(root, 'code')) assert.equal(el.children.every((c) => typeof c === 'string'), true);
  }
});

test('hostile text in the project id never reaches the title, the heading or the main label unescaped', () => {
  const html = renderFloorPage(hostileModel(), { mode: 'static' });
  assert.match(html, /<title>Factory floor: proj &quot;&gt;&lt;script&gt;/);
  assert.equal(html.includes('<script>alert(1)'), false);
  assert.equal(html.includes('onerror=alert(2)>'), false);
});

// ---- content

test('the one next action is at the top: a plain sentence, the exact command in code, and why', () => {
  const { root } = parse(renderFloorFragment(buildFloorModel({ policy, map: { ...fullMap(), slices: fullMap().slices.slice(0, 2) }, events: [], now: NOW })));
  const main = all(root, 'main')[0]!;
  const first = main.children.find((c): c is El => typeof c !== 'string')!;
  assert.equal(first.attrs['id'], 'next');
  const t = textOf(first);
  assert.match(t, /Start slice S1/);
  assert.equal(textOf(all(first, 'code')[0]!), 'arcfactory run S1');
  assert.match(t, /Why:/);
  assert.match(t, /Run this yourself in a terminal\./);
});

test('nothing needed: the page says so plainly and offers no command', () => {
  const events = everyStateLog().filter((e) => e.sliceId === 'S2' || e.sliceId === undefined);
  const m = buildFloorModel({ policy, map: { ...fullMap(), slices: fullMap().slices.filter((s) => s.id === 'S2') }, events, now: NOW });
  const { root } = parse(renderFloorFragment(m));
  const next = all(root, 'section').find((s) => s.attrs['id'] === 'next')!;
  assert.match(textOf(next), /Nothing needs you right now/);
  assert.equal(all(next, 'button').length, 0);
});

test('the banner is always on the page, in every mode and for every model, with the Gate 4 and alpha lines', () => {
  for (const model of [full(), empty(), full({ simulated: true }), full({ boundary: { verified: true, receiptId: 'br-1', seq: 3, runnerDigest: 'd'.repeat(64), checkedAt: NOW, validUntil: NOW, simulated: false } })]) {
    for (const html of [renderFloorPage(model, { mode: 'static' }), renderFloorPage(model, { mode: 'live' }), renderFloorFragment(model)]) {
      const { root } = parse(html);
      const banner = all(root, 'section').find((s) => s.attrs['id'] === 'banner')!;
      const t = textOf(banner);
      assert.match(t, /Gate 4 \(boundary\) is not met/);
      assert.match(t, /own repositories only/);
      assert.match(t, /Boundary (NOT VERIFIED|verified for this runner)/);
      assert.equal(all(banner, 'details').length, 0, 'not collapsible');
      assert.equal(/hidden|display:\s*none/.test(banner.attrs['class'] ?? ''), false);
      assert.equal(banner.attrs['hidden'], undefined);
    }
  }
  assert.match(textOf(parse(renderFloorFragment(full({ simulated: true }))).root), /SIMULATED DEMO DATA: every record on this page comes from a labelled synthetic fixture/);
  assert.equal(/SIMULATED DEMO DATA/.test(renderFloorFragment(full())), false, 'and it is absent when the data are not simulated');
});

test('the CSS never hides the banner: no rule targets it with display none or a narrow-screen hide', () => {
  const css = textOf(all(parse(renderFloorPage(full(), { mode: 'static' })).root, 'style')[0]!, new Set());
  assert.equal(/\.banner[^{]*\{[^}]*(display:\s*none|visibility:\s*hidden)/.test(css), false);
  assert.equal(/\.facts[^{]*\{[^}]*display:\s*none/.test(css), false);
});

test('the line: an ordered list of the eight stations with cards beneath, and the Unplaced lane only when needed', () => {
  const { root } = parse(renderFloorFragment(full()));
  const ol = all(root, 'ol').find((o) => (o.attrs['class'] ?? '') === 'line')!;
  const stations = ol.children.filter((c): c is El => typeof c !== 'string');
  assert.deepEqual(stations.map((s) => s.attrs['id']), ['map', 'ready', 'maker', 'checks', 'checker', 'repair', 'owner_review', 'packet'].map((s) => `station-${s}`));
  assert.equal(all(root, 'article').length, 17);
  assert.equal(all(root).some((e) => e.attrs['id'] === 'unplaced'), false);
  const events = everyStateLog();
  events.push({ seq: events.length + 1, ts: NOW, type: 'slice.label', runId: 'run-S2', sliceId: 'S2', data: { label: 'accepted' } });
  const un = parse(renderFloorFragment(full({ events }))).root;
  const sec = all(un, 'section').find((s) => s.attrs['id'] === 'unplaced')!;
  assert.match(textOf(sec), /Citation endpoint/);
  assert.match(textOf(sec), /"accepted"/);
  assert.equal(all(un, 'article').length, 17, 'the slice is shown once, in Unplaced');
});

test('a card shows id and title first, then the state word, attempt n of max, receipt chips and what it waits on', () => {
  const { root } = parse(renderFloorFragment(full()));
  const card = all(root, 'article').find((a) => a.attrs['id'] === 'slice-S5')!;
  const kids = card.children.filter((c): c is El => typeof c !== 'string');
  assert.equal(kids[0]!.tag, 'h4');
  assert.match(textOf(kids[0]!), /^S5\s*Answer cache$/);
  assert.match(textOf(kids[1]!), /Failed/);
  const t = textOf(card);
  assert.match(t, /Attempt 1 of 3/);
  assert.match(t, /lint: fail/);
  assert.match(t, /unit: pass/);
  assert.match(t, /Waiting on:/);
  assert.equal(all(card, 'details').length, 1);
});

test('evidence before opinion: every receipt chip, state and finding count links to a Log entry that exists, and nothing is cited that is not listed', () => {
  const { root } = parse(renderFloorFragment(full()));
  const byId = new Map(all(root).filter((e) => e.attrs['id']).map((e) => [e.attrs['id']!, e]));
  const log = all(root, 'section').find((s) => s.attrs['id'] === 'log')!;
  const listed = new Set(all(log, 'li').map((li) => li.attrs['id']));
  let links = 0;
  for (const a of all(root, 'a')) {
    const h = a.attrs['href']!;
    if (!h.startsWith('#ev-')) continue;
    links++;
    assert.ok(byId.has(h.slice(1)), `${h} exists`);
    assert.ok(listed.has(h.slice(1)), `${h} is in the Log`);
  }
  assert.ok(links > 40);
  const chip = all(root, 'a').find((a) => (a.attrs['class'] ?? '').startsWith('chip'))!;
  assert.match(chip.attrs['href']!, /^#ev-\d+$/);
  for (const li of all(log, 'li')) { assert.match(textOf(li), /^#\d+\S+\d{4}-\d\d-\d\dT/); }
  // every log entry is cited from somewhere outside the log
  const outside = new Set(all(root, 'a').map((a) => a.attrs['href']));
  for (const id of listed) assert.ok(outside.has(`#${id}`), `${id} is listed but nothing cites it`);
});

test('progressive disclosure: details are native and closed; their content is in the page, nothing loads lazily', () => {
  const html = renderFloorFragment(full());
  const { root } = parse(html);
  for (const d of all(root, 'details')) assert.equal(d.attrs['open'], undefined);
  assert.equal(/loading=|lazy|IntersectionObserver/.test(html), false);
  const d = all(root, 'details').find((x) => x.attrs['id'] === 'details-slice-S6')!;
  assert.match(textOf(d), /Attempt 1/);
  assert.match(textOf(d), /repair requested with 1 finding/);
  const s1 = all(root, 'details').find((x) => x.attrs['id'] === 'details-slice-S1')!;
  assert.match(textOf(s1), /Exported to/);
  assert.match(textOf(s1), /proof-packet\.md/);
});

test('findings text is capped and escaped inside the disclosure', () => {
  const events = everyStateLog();
  events.push({ seq: events.length + 1, ts: NOW, type: 'checker.result', runId: 'run-S12', sliceId: 'S12', attempt: 1, data: { verdict: 'fail', candidateHead: `${(12).toString(16).padStart(7, '0')}${'a'.repeat(33)}`, findings: [{ id: 'F-1', severity: 'major', summary: `<b>bold</b> ${'z'.repeat(900)}` }] } });
  const { root } = parse(renderFloorFragment(full({ events })));
  const d = all(root, 'details').find((x) => x.attrs['id'] === 'details-slice-S12')!;
  assert.match(textOf(d), /<b>bold<\/b>/);
  assert.equal(all(d, 'b').length, 0);
  assert.ok(textOf(d).length < 1200);
});

test('empty state: with no project the whole pipeline is still drawn, with a calm message and the exact command to start', () => {
  const { root } = parse(renderFloorFragment(empty()));
  const ol = all(root, 'ol').find((o) => o.attrs['class'] === 'line')!;
  assert.equal(ol.children.filter((c) => typeof c !== 'string').length, 8);
  const t = textOf(all(root, 'section').find((s) => s.attrs['id'] === 'line')!);
  assert.match(t, /No slices yet/);
  assert.match(t, /arcfactory start "<your goal>"/);
  assert.equal(all(root, 'article').length, 0);
  assert.match(textOf(all(root, 'section').find((s) => s.attrs['id'] === 'log')!), /No event is cited/);
});

test('the footer says what the page was generated from and that it cannot change anything', () => {
  const m = full();
  for (const mode of MODES) {
    const { root } = parse(renderFloorPage(m, { mode }));
    const t = textOf(all(root, 'footer')[0]!);
    assert.match(t, new RegExp(`Generated from ${m.events.count} events \\(digest ${m.events.digest.slice(0, 16)}\\) at ${NOW.replace(/\./g, '\\.')}; this page cannot change anything\\.`));
  }
  assert.match(textOf(all(parse(renderFloorPage(m, { mode: 'static' })).root, 'footer')[0]!), /static snapshot\. It does not update/);
});

test('walk and parse helpers notice breakage (a self-test of the test helper)', () => {
  assert.notDeepEqual(parseHtml('<p><b></p>').errors, []);
  assert.notDeepEqual(parseHtml('<p class=x>').errors, []);
  let n = 0; walk(parseHtml('<ul><li>a</li><li>b</li></ul>').root, () => { n++; });
  assert.equal(n, 4);
});
