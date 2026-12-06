export interface RedactOptions { emails?: boolean }
export interface RedactResult { text: string; count: number; kinds: string[] }
/** kind -> number of masked occurrences. Shared across calls to total a whole packet. */
export type RedactTally = Map<string, number>;

interface Rule {
  kind: string;
  pattern: RegExp;
  /** Return the replacement for a match, or null to leave it untouched (e.g. already masked). */
  replace?: (groups: string[]) => string | null;
}

const mask = (kind: string) => `[REDACTED:${kind}]`;

// Order matters: specific token shapes first, generic key=value assignments last.
const RULES: Rule[] = [
  { kind: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g },
  { kind: 'aws-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g },
  { kind: 'api-key', pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { kind: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  {
    kind: 'credential',
    pattern: /\b([\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|credential)[\w.-]*)(["']?\s*[:=]\s*)(["']?)([^\s"',;]+)/gi,
    replace: ([, key = '', sep = '', quote = '', value = '']) =>
      value.startsWith('[REDACTED') ? null : `${key}${sep}${quote}${mask('credential')}`,
  },
];
const EMAIL: Rule = { kind: 'email', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g };

/** Redact `text`, adding per-kind counts to `tally`. */
export function redactInto(text: string, tally: RedactTally, opts: RedactOptions = {}): string {
  let out = text;
  for (const rule of opts.emails ? [...RULES, EMAIL] : RULES) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      const whole = args[0] as string;
      const replacement = rule.replace ? rule.replace(args.slice(0, -2) as string[]) : mask(rule.kind);
      if (replacement === null) return whole;
      tally.set(rule.kind, (tally.get(rule.kind) ?? 0) + 1);
      return replacement;
    });
  }
  return out;
}

export function redact(text: string, opts: RedactOptions = {}): RedactResult {
  const tally: RedactTally = new Map();
  const out = redactInto(text, tally, opts);
  let count = 0;
  for (const n of tally.values()) count += n;
  return { text: out, count, kinds: [...tally.keys()].sort() };
}
