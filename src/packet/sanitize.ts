import { redact } from './redact.ts';
import type { RedactOptions } from './redact.ts';

// C0 (incl. tab, CR, LF), DEL, C1, the Unicode line/paragraph separators, the bidi marks/overrides/isolates, and the invisible format
// characters: zero-width space/joiners (U+200B-U+200F), word joiner and invisible operators (U+2060-U+2064), the deprecated format
// controls (U+206A-U+206F), Arabic letter mark, Mongolian vowel separator, BOM, interlinear annotation marks and the tag block
// (U+E0000-U+E007F, which can smuggle an invisible ASCII message). Any of them lets untrusted text start a new line, reorder one, or
// carry content a reader cannot see, inside output a human reads as trusted.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

const NAMED: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** Replace every line-breaking or control character by a visible escape (`\n`, `\r`, `\t`, `\xNN`, `\uNNNN`). Never emits a raw newline. */
export function escapeControl(text: string): string {
  return text.replace(CONTROL, (c) => {
    const named = NAMED[c];
    if (named) return named;
    const code = c.codePointAt(0)!;
    if (code > 0xffff) return `\\u{${code.toString(16)}}`;
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/**
 * THE sanitizer for untrusted text that reaches a human surface: CLI output, status lines, packet Markdown.
 * Secrets are masked first (a PEM body spans lines, so masking must see the raw newlines), then control characters
 * become visible escapes. The result is always a single line.
 */
export function sanitize(text: string, opts: RedactOptions = {}): string {
  return escapeControl(redact(text, opts).text);
}
