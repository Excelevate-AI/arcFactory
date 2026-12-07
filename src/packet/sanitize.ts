import { redact } from './redact.ts';
import type { RedactOptions } from './redact.ts';

// C0 (incl. tab, CR, LF), DEL, C1, the Unicode line/paragraph separators and the bidi override/isolate controls.
// Any of them lets untrusted text start a new line, or visually reorder one, inside output a human reads as trusted.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

const NAMED: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** Replace every line-breaking or control character by a visible escape (`\n`, `\r`, `\t`, `\xNN`, `\uNNNN`). Never emits a raw newline. */
export function escapeControl(text: string): string {
  return text.replace(CONTROL, (c) => {
    const named = NAMED[c];
    if (named) return named;
    const code = c.charCodeAt(0);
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
