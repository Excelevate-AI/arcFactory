// The snag redactor: the packet redactor (secret shapes, credential assignments, URL credentials, auth headers, emails) plus the three
// things a pasted friction report leaks that a proof packet does not care about: the owner's home directory, their user name inside it,
// and long opaque tokens that match no known shape. It is BEST EFFORT. It removes what it recognises; it cannot know what is private.
// A snag is for the owner to read before anything is shared, and nothing here is ever sent anywhere.
import { homedir } from 'node:os';
import { redact as redactSecrets } from '../packet/redact.ts';
import { escapeControl } from '../packet/sanitize.ts';

export interface SnagRedaction {
  /** One line: secrets, emails, home paths and opaque tokens masked; control characters escaped; whitespace collapsed. */
  text: string;
  /** How many substitutions were made. */
  redactions: number;
}

export interface SnagRedactOptions {
  /** Extra directories to mask as `~` (the running user's home directory is added by the caller from the environment). */
  homeDirs?: readonly string[];
}

const mask = (kind: string) => `[REDACTED:${kind}]`;

/** `C:\Users\alice\work` or `C:/Users/alice/work` -> `~\work`; `D:\Documents and Settings\bob`. The user name goes with it. */
const WINDOWS_HOME = /\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'`:*?<>|]+/gi;
/** `/home/alice/src`, `/Users/alice/src`, and the WSL spelling `/mnt/c/Users/alice/src`. A path segment that merely contains `home` is left alone. */
const POSIX_HOME = /(^|[^\w.~-])(?:\/mnt\/[a-z])?\/(?:home|Users)\/[^\\/\s"'`:]+/g;
const ROOT_HOME = /(^|[^\w.~-])\/root(?=[\\/\s"'`:]|$)/g;
/** 32+ URL-safe characters with an upper-case letter, a lower-case letter and a digit and no separator: a token, not an identifier or a git id. */
const OPAQUE = /(?<![A-Za-z0-9_+/=-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_+/=-])/g;

/** `--token abc`, `--api-key=abc`, `-p`-less long flags that carry a credential word: the packet rules only see `key=value` and `key: value`. A value that is itself a flag is left alone. */
const CREDENTIAL_FLAG = /(--[\w-]*(?:password|passwd|token|secret|api-?key)[\w-]*)([= ]\s*)(?!-|\[REDACTED)(\S+)/gi;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A literal home directory, matched with either slash and (for a drive path) any case. */
function literalHome(dir: string): RegExp | null {
  const trimmed = dir.replace(/[\\/]+$/, '');
  if (trimmed.length < 4 || /^[A-Za-z]:$/.test(trimmed)) return null;
  const body = trimmed.split(/[\\/]+/).filter((s) => s !== '' || trimmed.startsWith('/')).map(escapeRe).join('[\\\\/]+');
  const flags = /^[A-Za-z]:/.test(trimmed) ? 'gi' : 'g';
  return new RegExp(`(?<![A-Za-z0-9_.-])${body}(?=[\\\\/\\s"'\`:]|$)`, flags);
}

/** The home directories of the current process, from the environment first and the OS second. */
export function homeDirsOf(env: Record<string, string | undefined>): string[] {
  const found = [env['HOME'], env['USERPROFILE']].filter((d): d is string => typeof d === 'string' && d !== '');
  try { found.push(homedir()); } catch { /* no home directory: the pattern rules still apply */ }
  return [...new Set(found)];
}

export function redactSnagText(raw: string, opts: SnagRedactOptions = {}): SnagRedaction {
  const base = redactSecrets(raw, { emails: true });
  let text = base.text;
  let count = base.count;
  const sub = (re: RegExp, to: (m: string, lead: string) => string): void => {
    text = text.replace(re, (m: string, lead?: string) => { count++; return to(m, typeof lead === 'string' ? lead : ''); });
  };
  // Literal home directories first, so a home that is not under /home or C:\Users (a mounted drive, a service account) is still masked.
  for (const dir of opts.homeDirs ?? []) {
    const re = literalHome(dir);
    if (re) sub(re, () => '~');
  }
  text = text.replace(CREDENTIAL_FLAG, (_m: string, flag: string, sep: string) => { count++; return `${flag}${sep}${mask('credential-flag')}`; });
  sub(WINDOWS_HOME, () => '~');
  sub(POSIX_HOME, (_m, lead) => `${lead}~`);
  sub(ROOT_HOME, (_m, lead) => `${lead}~`);
  sub(OPAQUE, () => mask('opaque-token'));
  // One line: line breaks and tabs become a space, any other control character a visible escape, then runs of spaces collapse.
  text = escapeControl(text.replace(/[\r\n\t]+/g, ' ')).replace(/ {2,}/g, ' ').trim();
  return { text, redactions: count };
}
