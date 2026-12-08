/**
 * The `claude` flags the adapter passes, and why. Confirmation is read from `claude --help` of the installed CLI at
 * run time (`arcfactory gate0`), not assumed: a flag that is not listed there is reported MISSING.
 */
export interface FlagNeed {
  flag: string;
  why: string;
  /** false: only needed when the owner configures the matching option. */
  required: boolean;
  /** Owner option that makes an optional flag required, if any. */
  option?: string;
}

export const FLAG_NEEDS: readonly FlagNeed[] = [
  { flag: '--print', why: 'non-interactive run: print the response and exit', required: true },
  { flag: '--output-format', why: 'one machine-readable result object, with the CLI-reported session id', required: true },
  { flag: '--json-schema', why: 'ask for output that matches the bridge result schema', required: true },
  { flag: '--allowedTools', why: 'pre-approve exactly the tool rules the invocation allows', required: true },
  { flag: '--tools', why: 'make only the invocation\'s built-in tools exist (a checker has no Edit or Bash)', required: true },
  { flag: '--permission-mode', why: 'fix the permission mode; bypassPermissions is never offered', required: true },
  { flag: '--permission-prompts', why: 'nobody answers prompts: anything that would prompt is denied', required: true },
  { flag: '--session-id', why: 'a fresh, known session id for every call', required: true },
  { flag: '--no-session-persistence', why: 'the session cannot be resumed by a later role', required: true },
  { flag: '--plugin-dir', why: 'load the owner-supplied arcStack plugin directory for this session', required: false, option: '--plugin-dir' },
  { flag: '--restricted', why: 'confine the file tools to the working directory', required: false, option: '--restricted' },
  { flag: '--max-turns', why: 'cap the number of agent turns', required: false, option: '--max-turns' },
  { flag: '--max-budget-usd', why: 'cap the spend of one call', required: false, option: '--max-budget-usd' },
];

/** Every `-x` / `--long-name` that heads an option line of `claude --help`. Mentions inside descriptions are not options. */
export function parseHelpFlags(help: string): Set<string> {
  const flags = new Set<string>();
  for (const line of help.split(/\r?\n/)) {
    if (!/^\s{1,6}-/.test(line)) continue;
    const head = line.trim().split(/\s{2,}/)[0] ?? '';
    for (const m of head.matchAll(/(?:^|[\s,])(--?[A-Za-z][\w-]*)/g)) flags.add(m[1]!);
  }
  return flags;
}
