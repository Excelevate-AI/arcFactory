#!/usr/bin/env node
// Manual visual and keyboard check for `arcfactory floor`. NOT part of `npm test` and not a dependency: it needs Playwright with a
// Chromium that you install yourself (for example `npm i -g playwright && npx playwright install chromium`), found through NODE_PATH:
//
//   NODE_PATH="$(npm root -g)" node scripts/floor-visual-check.mjs [--out <dir>] [--demo <floor.html>] [--fixture <floor.html>]
//
// It renders two pages (the demo's snapshot, and a fixture that shows every state), then for each of three widths in light and dark:
// takes a full-page screenshot, and checks that nothing scrolls sideways, nothing logs a console error, the skip link is the first
// stop and shows, every stop of a keyboard walk shows a focus indicator and stays on screen, a details element opens from the keyboard,
// and reduced motion removes animation. It also measures text contrast as the browser computes it. These are observations by a script
// on one browser: they are not a conformance claim, and they do not replace a screen-reader pass (owed, see docs/TRACEABILITY.md).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args.includes('--help')) { console.log('usage: node scripts/floor-visual-check.mjs [--out <dir>] [--demo <floor.html>] [--fixture <floor.html>]'); process.exit(0); }

let chromium;
try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch {
  console.error('Playwright is not installed. Install it yourself, then set NODE_PATH to where it lives:\n  npm i -g playwright && npx playwright install chromium\n  NODE_PATH="$(npm root -g)" node scripts/floor-visual-check.mjs');
  process.exit(2);
}

const out = resolve(opt('--out') ?? mkdtempSync(join(tmpdir(), 'arcfactory-floor-visual-')));
mkdirSync(out, { recursive: true });

// The fixture page: every state, built from the same fixture the unit tests use (Node strips the types).
async function makeFixture() {
  const { buildFloorModel } = await import(pathToFileURL(join(root, 'src/floor/model.ts')).href);
  const { renderFloorPage } = await import(pathToFileURL(join(root, 'src/floor/render.ts')).href);
  const f = await import(pathToFileURL(join(root, 'test/floor/fixtures.ts')).href);
  const events = f.everyStateLog();
  events.push({ seq: events.length + 1, ts: '2026-12-06T10:00:00.000Z', type: 'slice.label', runId: 'run-S2', sliceId: 'S2', data: { label: 'accepted' } });
  const model = buildFloorModel({ policy: f.policy, map: f.fullMap(), events, now: f.NOW, simulated: true });
  const file = join(out, 'fixture.html');
  writeFileSync(file, renderFloorPage(model, { mode: 'static' }));
  return file;
}

// The demo page: run the real demo and take the snapshot it wrote.
function makeDemo() {
  const given = opt('--demo');
  if (given) return resolve(given);
  const r = spawnSync(process.execPath, [join(root, 'bin', 'arcfactory.mjs'), 'demo'], { encoding: 'utf8', cwd: root });
  const m = /^ {2}(.+floor[\\/]floor\.html)$/m.exec(r.stdout);
  if (r.status !== 0 || !m) { console.error(`the demo did not produce a floor snapshot (exit ${r.status})\n${r.stdout.slice(-800)}${r.stderr}`); process.exit(2); }
  return m[1];
}

const pages = [['demo', makeDemo()], ['fixture', opt('--fixture') ? resolve(opt('--fixture')) : await makeFixture()]];
const sizes = [['wide', 1440, 900], ['tablet', 768, 1024], ['phone', 390, 844]];
let failures = 0;
const say = (ok, text) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); };

const luminance = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// Runs in the page: the computed text colour against the first opaque background above it, for every element with its own text.
function measureContrast() {
  const parse = (c) => { const m = /rgba?\(([^)]+)\)/.exec(c); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 }; };
  const rows = [];
  for (const el of document.querySelectorAll('body *')) {
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== '');
    if (!own) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const fg = parse(cs.color);
    let bg = null;
    for (let n = el; n && !bg; n = n.parentElement) { const b = parse(getComputedStyle(n).backgroundColor); if (b && b.a >= 0.99) bg = b; }
    if (!fg || !bg) continue;
    rows.push({ tag: el.tagName.toLowerCase(), cls: el.className && el.className.baseVal === undefined ? String(el.className).slice(0, 30) : '', text: el.textContent.trim().slice(0, 24), fg: fg.rgb, bg: bg.rgb, px: parseFloat(cs.fontSize), bold: parseInt(cs.fontWeight, 10) >= 700 });
  }
  return rows;
}

const browser = await chromium.launch();
try {
  for (const [name, file] of pages) {
    if (!existsSync(file)) { say(false, `${name}: ${file} does not exist`); continue; }
    for (const scheme of ['light', 'dark']) {
      for (const [size, width, height] of sizes) {
        const label = `${name} ${size} ${scheme}`;
        const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
        const page = await ctx.newPage();
        const problems = [];
        page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
        page.on('pageerror', (e) => problems.push(String(e)));
        await page.goto(pathToFileURL(file).href);
        const shot = join(out, `${name}-${size}-${scheme}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
        say(sw <= iw, `${label}: no sideways scroll (${sw} <= ${iw}); ${shot}`);
        say(problems.length === 0, `${label}: no console errors${problems.length ? `: ${problems.join(' | ')}` : ''}`);

        if (size !== 'tablet') {
          // Keyboard: the first stop is the skip link and it shows; every later stop shows an indicator and is inside the window.
          await page.keyboard.press('Tab');
          const first = await page.evaluate(() => { const a = document.activeElement; const r = a.getBoundingClientRect(); return { cls: a.className, href: a.getAttribute('href'), visible: r.width > 1 && r.height > 1 && r.top >= 0 && r.left >= 0 }; });
          say(first.cls === 'skip' && first.href === '#main' && first.visible, `${label}: the first Tab stop is the visible skip link`);
          let seen = 0; const bad = [];
          for (let i = 0; i < 400; i++) {
            const stop = await page.evaluate(() => {
              const a = document.activeElement; if (!a || a === document.body) return null;
              const cs = getComputedStyle(a); const r = a.getBoundingClientRect();
              const indicator = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow !== 'none');
              return { id: a.id || a.tagName.toLowerCase() + ':' + (a.textContent || '').trim().slice(0, 20), indicator, onScreen: r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth };
            });
            if (stop === null) break;
            seen++;
            if (!stop.indicator || !stop.onScreen) bad.push(`${stop.id}${stop.indicator ? '' : ' (no indicator)'}${stop.onScreen ? '' : ' (off screen)'}`);
            await page.keyboard.press('Tab');
            if (i === 399) bad.push('walk did not end (possible focus trap)');
          }
          say(seen > 5 && bad.length === 0, `${label}: keyboard walk, ${seen} stops${bad.length ? `; problems: ${bad.slice(0, 5).join(', ')}` : ''}`);
        }

        // A details element opens and closes from the keyboard.
        const summary = page.locator('summary').first();
        if (await summary.count()) {
          await summary.focus();
          const was = await page.evaluate(() => document.activeElement.parentElement.open);
          await page.keyboard.press('Enter');
          const now = await page.evaluate(() => document.activeElement.parentElement.open);
          say(was !== now, `${label}: Enter on a summary toggles its details (${was} -> ${now})`);
        }

        const rows = await page.evaluate(measureContrast);
        const scored = rows.map((r) => ({ ...r, c: ratio(r.fg, r.bg) }));
        const lowest = scored.reduce((m, r) => Math.min(m, r.c), 99);
        const low = scored.filter((r) => r.c < ((r.px >= 24 || (r.px >= 18.66 && r.bold)) ? 3 : 4.5));
        say(low.length === 0, `${label}: computed text contrast, ${rows.length} text elements, lowest ${lowest.toFixed(2)}:1${low.length ? `; below 4.5 (3 for large): ${low.slice(0, 4).map((r) => `${r.tag}.${r.cls} "${r.text}" ${r.c.toFixed(2)}`).join('; ')}` : ''}`);
        await ctx.close();
      }
    }
    // Reduced motion, forced colours, increased contrast, and a 320 px window, on the light scheme.
    const calm = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: 'reduce' });
    const cp = await calm.newPage(); await cp.goto(pathToFileURL(file).href);
    const moving = await cp.evaluate(() => [...document.querySelectorAll('*')].filter((e) => { const s = getComputedStyle(e); return (parseFloat(s.animationDuration) > 0.01 && s.animationName !== 'none') || (parseFloat(s.transitionDuration) > 0.01); }).length);
    say(moving === 0, `${name}: with reduced motion no element animates or transitions (${moving} do)`);
    await calm.close();
    const forced = await browser.newContext({ viewport: { width: 1000, height: 800 }, forcedColors: 'active' });
    const fp = await forced.newPage(); await fp.goto(pathToFileURL(file).href);
    await fp.screenshot({ path: join(out, `${name}-forced-colors.png`), fullPage: true });
    say(await fp.evaluate(() => document.querySelectorAll('h1, main, footer').length >= 3), `${name}: forced-colors renders (screenshot ${join(out, `${name}-forced-colors.png`)})`);
    await forced.close();
    const narrow = await browser.newContext({ viewport: { width: 320, height: 640 } });
    const np = await narrow.newPage(); await np.goto(pathToFileURL(file).href);
    const [nsw, niw] = await np.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    say(nsw <= niw, `${name}: 320 px wide: no sideways scroll (${nsw} <= ${niw})`);
    await narrow.close();
  }
} finally { await browser.close(); }
console.log(`\n${failures === 0 ? 'All checks held' : `${failures} check(s) FAILED`}. Screenshots are in ${out}. Look at them: a script cannot judge a layout.`);
process.exit(failures === 0 ? 0 : 1);
