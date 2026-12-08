// The factory floor's colours, defined once. `style.ts` writes them into CSS custom properties and nothing else in src/floor/ names a
// colour, so the contrast table below covers every foreground/background pair the page can show. test/floor/contrast.test.ts computes the
// WCAG 2 relative-luminance ratio of every pair in both themes.

export const TOKEN_NAMES = [
  'paper', 'surface', 'surfaceAlt', 'ink', 'inkMuted', 'line',
  'accent', 'accentInk', 'accentSoft', 'accentSoftInk',
  'focus',
  'passInk', 'passSoft', 'attentionInk', 'attentionSoft', 'blockedInk', 'blockedSoft', 'waitingInk', 'waitingSoft', 'activeInk', 'activeSoft', 'idleInk', 'idleSoft',
  'bannerBg', 'bannerInk', 'bannerFocus',
] as const;
export type TokenName = (typeof TOKEN_NAMES)[number];
export type Palette = Record<TokenName, string>;

/** Warm paper, deep ink, one blue-green accent. */
export const LIGHT: Palette = {
  paper: '#fbf8f1', surface: '#ffffff', surfaceAlt: '#f1ebdd', ink: '#1c2230', inkMuted: '#4b5365', line: '#7d7868',
  accent: '#0b5a63', accentInk: '#ffffff', accentSoft: '#d9eeee', accentSoftInk: '#07474f',
  focus: '#1d4ed8',
  passInk: '#1b6636', passSoft: '#e1f2e6', attentionInk: '#7a4a00', attentionSoft: '#fbeccb', blockedInk: '#9a1b1b', blockedSoft: '#fbe2de',
  waitingInk: '#3c4a9b', waitingSoft: '#e5e8fb', activeInk: '#0b5a63', activeSoft: '#d9eeee', idleInk: '#4b5365', idleSoft: '#ebe5d8',
  bannerBg: '#22293a', bannerInk: '#f6f2e8', bannerFocus: '#9dbcff',
};

export const DARK: Palette = {
  paper: '#13161b', surface: '#1b1f27', surfaceAlt: '#232833', ink: '#ebeef4', inkMuted: '#b3bbcb', line: '#7b8598',
  accent: '#6ccdd2', accentInk: '#0a1b1d', accentSoft: '#173b3f', accentSoftInk: '#a9e6e9',
  focus: '#8db3ff',
  passInk: '#82dc9e', passSoft: '#16301f', attentionInk: '#f1c35f', attentionSoft: '#3a2c0a', blockedInk: '#ff9f96', blockedSoft: '#3d1b19',
  waitingInk: '#b2bcff', waitingSoft: '#222a55', activeInk: '#7fd6dc', activeSoft: '#143338', idleInk: '#b3bbcb', idleSoft: '#272c36',
  bannerBg: '#0c0f14', bannerInk: '#f1ede3', bannerFocus: '#8db3ff',
};

export const THEMES = { light: LIGHT, dark: DARK } as const;

export interface ContrastPair {
  fg: TokenName;
  bg: TokenName;
  /** 4.5 for text, 3 for large text, borders, focus rings and status edges. */
  min: 4.5 | 3;
  what: string;
}

const text = (fg: TokenName, bg: TokenName, what: string): ContrastPair => ({ fg, bg, min: 4.5, what });
const ui = (fg: TokenName, bg: TokenName, what: string): ContrastPair => ({ fg, bg, min: 3, what });

/** Every pairing `style.ts` uses. Adding a rule that pairs two tokens not listed here is a bug the contrast test cannot see, so keep this list and the CSS together. */
export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  text('ink', 'paper', 'body text on paper'),
  text('ink', 'surface', 'text on cards'),
  text('ink', 'surfaceAlt', 'text on quiet bands'),
  text('inkMuted', 'paper', 'secondary text on paper'),
  text('inkMuted', 'surface', 'secondary text on cards'),
  text('inkMuted', 'surfaceAlt', 'secondary text on quiet bands'),
  text('accent', 'paper', 'links on paper'),
  text('accent', 'surface', 'links on cards'),
  text('accent', 'surfaceAlt', 'links on quiet bands'),
  text('accentInk', 'accent', 'text on accent buttons'),
  text('accentSoftInk', 'accentSoft', 'text on soft accent chips'),
  text('bannerInk', 'bannerBg', 'banner text'),
  text('passInk', 'passSoft', 'pass chip text'),
  text('attentionInk', 'attentionSoft', 'attention chip text'),
  text('blockedInk', 'blockedSoft', 'blocked chip text'),
  text('waitingInk', 'waitingSoft', 'waiting chip text'),
  text('activeInk', 'activeSoft', 'active chip text'),
  text('idleInk', 'idleSoft', 'idle chip text'),
  text('passInk', 'surface', 'pass text on cards'),
  text('attentionInk', 'surface', 'attention text on cards'),
  text('blockedInk', 'surface', 'blocked text on cards'),
  text('waitingInk', 'surface', 'waiting text on cards'),
  text('activeInk', 'surface', 'active text on cards'),
  text('idleInk', 'surface', 'idle text on cards'),
  ui('line', 'paper', 'borders against paper'),
  ui('line', 'surface', 'borders against cards'),
  ui('line', 'surfaceAlt', 'borders against quiet bands'),
  ui('focus', 'paper', 'focus ring on paper'),
  ui('focus', 'surface', 'focus ring on cards'),
  ui('focus', 'surfaceAlt', 'focus ring on quiet bands'),
  ui('bannerFocus', 'bannerBg', 'focus ring on the banner'),
  ui('passInk', 'surface', 'pass status edge'),
  ui('attentionInk', 'surface', 'attention status edge'),
  ui('blockedInk', 'surface', 'blocked status edge'),
  ui('waitingInk', 'surface', 'waiting status edge'),
  ui('activeInk', 'surface', 'active status edge'),
  ui('idleInk', 'surface', 'idle status edge'),
];
