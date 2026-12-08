export interface RedactOptions { emails?: boolean }
export interface RedactResult { text: string; count: number; kinds: string[] }
/** kind -> number of masked occurrences. Shared across calls to total a whole packet. */
export type RedactTally = Map<string, number>;

export interface RedactionRule {
  kind: string;
  pattern: RegExp;
  /** Return the replacement for a match, or null to leave it untouched (e.g. already masked). */
  replace?: (groups: string[]) => string | null;
}

const mask = (kind: string) => `[REDACTED:${kind}]`;

// Order matters: specific token shapes first, generic key=value assignments last.
export const REDACTION_RULES: readonly RedactionRule[] = [
  { kind: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g },
  { kind: 'aws-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g },
  { kind: 'api-key', pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { kind: 'slack-token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}|\bxapp-[A-Za-z0-9-]{10,}/g },
  { kind: 'stripe-key', pattern: /\b(?:[sr]k|pk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}/g },
  { kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]*)?/g },
  // user:password@ inside a URL authority. Keeps scheme and host so the packet still says where.
  {
    kind: 'url-credentials',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:?#]+:[^\s/@]+@/gi,
    replace: ([, scheme = '']) => `${scheme}[REDACTED:url-credentials]@`,
  },
  // HTTP Basic: the header form, or a base64 blob that carries padding (so the prose word "Basic" is left alone).
  {
    kind: 'basic-auth',
    pattern: /\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?)Basic\s+[A-Za-z0-9+/]{6,}={0,2}|\bBasic\s+[A-Za-z0-9+/]{6,}={1,2}/gi,
    replace: ([, head]) => `${head ?? ''}[REDACTED:basic-auth]`,
  },
  { kind: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  // Any other Authorization scheme (`Token x`, `ApiKey x`, `Digest x`, a bare value). Earlier rules have already masked Bearer/Basic.
  {
    kind: 'auth-header',
    pattern: /\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?)(?:[A-Za-z][\w-]*[ \t]+)?([^\s"',;]{6,})/gi,
    replace: ([, head = '', value = '']) => (value.startsWith('[REDACTED') ? null : `${head}${mask('auth-header')}`),
  },
  // Cookie headers carry session credentials: keep the header name, mask every value on the line.
  {
    kind: 'cookie',
    pattern: /\b((?:Set-)?Cookie["']?\s*:\s*)([^\r\n]+)/gi,
    replace: ([, head = '', value = '']) => (value.startsWith('[REDACTED') ? null : `${head}${mask('cookie')}`),
  },
  // key = value for credential-looking keys. The key is a credential word anywhere in a name (DB_PASSWORD, api_key, auth_cookie) or a
  // name that ENDS in pass/pwd (DB_PASS, PASS=): `pass` inside other words (bypass, passed) is not a key. The separator may sit inside an
  // escaped JSON string (`\"password\":\"x\"`, a logged payload). A quoted value is masked to its closing quote, so a passphrase with
  // spaces is masked whole; an unquoted one to the next space, comma or semicolon.
  {
    kind: 'credential',
    pattern: /\b((?:[\w.-]*(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|credential|cookie)[\w.-]*)|(?:[\w.-]*[_.-])?(?:pass|pwd|pw))(\\*["']?\s*[:=]\s*)(?:(\\*)(["'])((?:(?!\3\4)[^\r\n])+)(\3\4|(?=[\r\n]|$))|([^\s"',;]+))/gi,
    replace: ([, key = '', sep = '', bs = '', quote = '', content, close = '', bare]) => {
      const value = content ?? bare ?? '';
      if (value.startsWith('[REDACTED')) return null;
      // A bare `pass`/`pw` key is also how test runners print counts (`tests_pass: 12`); leave those alone.
      if (/(?:^|[_.-])(?:pass|pwd|pw)$/i.test(key) && !/password|passwd|passphrase|secret|token|key|credential|cookie/i.test(key) && (/^\d{1,4}$/.test(value) || /^(?:true|false|null|ok|none)$/i.test(value))) return null;
      return content !== undefined ? `${key}${sep}${bs}${quote}${mask('credential')}${close}` : `${key}${sep}${mask('credential')}`;
    },
  },
];
const EMAIL: RedactionRule = { kind: 'email', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g };

// Rules whose match is one contiguous token. A log formatter that soft-wraps a long line can split such a token across two
// lines; each half is then too short for its rule. These are tried again on the two runs of token characters either side of a
// line break, joined (N16).
const TOKEN_KINDS: ReadonlySet<string> = new Set(['aws-key', 'github-token', 'api-key', 'slack-token', 'stripe-key', 'google-api-key', 'jwt']);
const WRAP = /(?<![A-Za-z0-9_.-])(?=([A-Za-z0-9_.-]+)(\r?\n[ \t]*)([A-Za-z0-9_.-]+))/g;

function maskWrappedTokens(text: string, tally: RedactTally): string {
  if (!text.includes('\n')) return text;
  const edits: Array<{ from: number; to: number; kind: string }> = [];
  for (const m of text.matchAll(WRAP)) {
    const [, a = '', gap = '', b = ''] = m;
    const joined = a + b;
    for (const rule of REDACTION_RULES) {
      if (!TOKEN_KINDS.has(rule.kind)) continue;
      for (const hit of joined.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags))) {
        const start = hit.index ?? 0;
        const end = start + hit[0].length;
        if (start >= a.length || end <= a.length) continue; // lies wholly in one half: the ordinary pass handles it
        // When the first line already ends in a complete token, the next line is a continuation only if it looks like token
        // material (it has a digit); otherwise `sk-...<EOL>Authorization` would swallow an ordinary following word.
        const aAlone = [...a.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags))].some((x) => (x.index ?? 0) + x[0].length === a.length);
        if (aAlone && !/\d/.test(joined.slice(a.length, end))) continue;
        const from = (m.index ?? 0) + start;
        edits.push({ from, to: (m.index ?? 0) + a.length + gap.length + (end - a.length), kind: rule.kind });
      }
    }
  }
  if (edits.length === 0) return text;
  edits.sort((x, y) => x.from - y.from);
  let out = '';
  let at = 0;
  for (const e of edits) {
    if (e.from < at) continue; // overlaps an earlier edit
    out += text.slice(at, e.from) + mask(e.kind);
    tally.set(e.kind, (tally.get(e.kind) ?? 0) + 1);
    at = e.to;
  }
  return out + text.slice(at);
}

/** Redact `text`, adding per-kind counts to `tally`. */
export function redactInto(text: string, tally: RedactTally, opts: RedactOptions = {}): string {
  let out = maskWrappedTokens(text, tally);
  for (const rule of opts.emails ? [...REDACTION_RULES, EMAIL] : REDACTION_RULES) {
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
