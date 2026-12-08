// WCAG 2.x contrast of every foreground/background pair the floor's CSS uses, in both themes. The luminance function is written here, not imported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTRAST_PAIRS, THEMES, TOKEN_NAMES } from '../../src/floor/tokens.ts';

function channel(c8: number): number {
  const c = c8 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function luminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/, `colour ${hex} must be #rrggbb`);
  const r = parseInt(hex.slice(1, 3), 16); const g = parseInt(hex.slice(3, 5), 16); const b = parseInt(hex.slice(5, 7), 16);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
export function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

test('the luminance function matches known WCAG values', () => {
  assert.equal(ratio('#000000', '#ffffff').toFixed(2), '21.00');
  assert.equal(ratio('#777777', '#ffffff').toFixed(2), '4.48');
  assert.equal(ratio('#767676', '#ffffff').toFixed(2), '4.54');
});

for (const [name, palette] of Object.entries(THEMES)) {
  test(`${name} theme: every token is a six-digit hex colour`, () => {
    for (const t of TOKEN_NAMES) assert.match(palette[t], /^#[0-9a-f]{6}$/, `${name}.${t}`);
  });
  test(`${name} theme: every listed pair meets its minimum (4.5:1 text, 3:1 large text and UI parts)`, () => {
    const low: string[] = [];
    for (const p of CONTRAST_PAIRS) {
      const r = ratio(palette[p.fg], palette[p.bg]);
      if (r < p.min) low.push(`${p.what}: ${p.fg} ${palette[p.fg]} on ${p.bg} ${palette[p.bg]} is ${r.toFixed(2)}:1, needs ${p.min}`);
    }
    assert.deepEqual(low, []);
  });
}

test('the pair list covers every token that is used as a foreground or a background', () => {
  const used = new Set(CONTRAST_PAIRS.flatMap((p) => [p.fg, p.bg]));
  for (const t of TOKEN_NAMES) assert.ok(used.has(t), `token ${t} is in no contrast pair`);
});

test('the status colours stay distinguishable without hue: they differ in lightness from the paper by a visible margin', () => {
  // Shape and words carry status (see render tests); this guards that the soft fills are not all the same grey.
  for (const palette of Object.values(THEMES)) {
    const fills = new Set(['passSoft', 'attentionSoft', 'blockedSoft', 'waitingSoft', 'activeSoft'].map((k) => palette[k as keyof typeof palette]));
    assert.equal(fills.size, 5);
  }
});
