import { resolveSpawn } from '../../checks/spawn.ts';
import type { SpawnContext } from '../../checks/spawn.ts';
import { bridgeResultJsonSchema } from '../../bridge/schema.ts';
import type { Invocation } from '../../bridge/schema.ts';

/** `claude --help` (2.1.337) lists these `--permission-mode` choices. `bypassPermissions` is deliberately not offered. */
export const PERMISSION_MODES = ['acceptEdits', 'auto', 'dontAsk', 'manual', 'plan'] as const;
export type PermissionMode = typeof PERMISSION_MODES[number];

/** Flags the adapter owns: an owner's `extraArgs` may not set or override them. */
const OWNED = new Set([
  '-p', '--print', '--output-format', '--input-format', '--json-schema', '--allowedTools', '--allowed-tools', '--tools',
  '--disallowedTools', '--disallowed-tools', '--permission-mode', '--permission-prompts', '--session-id', '--no-session-persistence',
  '--plugin-dir', '--max-turns', '--max-budget-usd', '--restricted', '--add-dir',
]);
/** Flags that would share a session between roles, or lift the permission ceiling. Never passed. */
const NEVER = new Set([
  '-c', '--continue', '-r', '--resume', '--fork-session', '--from-pr', '--teleport', '--bg', '--background', '--cloud',
  '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions',
]);

/** Throws TypeError naming the first extra argument the adapter refuses; call once when the runner is built. */
export function assertSafeExtraArgs(extra: readonly string[]): void {
  for (const a of extra) {
    const name = a.startsWith('--') ? a.split('=')[0]! : a;
    if (NEVER.has(name)) throw new TypeError(`extraArgs may not contain ${name}: it would share a session or lift the permission ceiling`);
    if (OWNED.has(name)) throw new TypeError(`extraArgs may not contain ${name}: the adapter sets it from the invocation`);
  }
}

export interface ArgsOptions {
  permissionMode?: PermissionMode;
  maxTurns?: number;
  maxBudgetUsd?: number;
  plugin?: { dir?: string };
  /** Pass `--restricted` (its --help: file tools confined to the working directories; also drops user/project settings and shell tools unless --tools names them). Off by default: its effect on plugin loading is UNCONFIRMED. */
  restricted?: boolean;
  extraArgs?: readonly string[];
}

export interface PlannedArgs {
  args: string[];
  /** true when `--json-schema` was left out because the command line could not carry it (see `planClaudeArgs`). */
  jsonSchemaOmitted: boolean;
}

/** `Bash(git status)` -> `Bash`: `--tools` takes tool names, `--allowedTools` takes rules. */
const toolName = (rule: string) => rule.replace(/\(.*$/s, '');

/**
 * The argv for one role call. The prompt is not here: it goes on stdin, because a Windows `.cmd` shim cannot carry quotes
 * or newlines in an argument. The JSON schema flag does carry quotes, so when `resolveSpawn` refuses the command line with
 * it the flag is dropped (the schema is still in the prompt and `invokeRole` still validates) and `jsonSchemaOmitted` says so.
 */
export function planClaudeArgs(
  command: string, invocation: Invocation, sessionId: string, opts: ArgsOptions, ctx: SpawnContext,
): PlannedArgs {
  const rules = invocation.allowedTools;
  const base: string[] = ['-p', '--output-format', 'json'];
  const tail: string[] = [];
  // `--tools` limits which built-in tools exist at all; `--allowedTools` only pre-approves rules. Both, so a read-only role has no Edit.
  tail.push('--tools', [...new Set(rules.map(toolName))].join(','));
  if (rules.length > 0) tail.push('--allowedTools', rules.join(','));
  tail.push('--permission-mode', opts.permissionMode ?? 'dontAsk', '--permission-prompts', 'none');
  tail.push('--session-id', sessionId, '--no-session-persistence');
  if (opts.plugin?.dir) tail.push('--plugin-dir', opts.plugin.dir);
  if (opts.restricted) tail.push('--restricted');
  if (opts.maxTurns !== undefined) tail.push('--max-turns', String(opts.maxTurns));
  if (opts.maxBudgetUsd !== undefined) tail.push('--max-budget-usd', String(opts.maxBudgetUsd));
  tail.push(...(opts.extraArgs ?? []));
  const withSchema = [...base, '--json-schema', JSON.stringify(bridgeResultJsonSchema(invocation.role)), ...tail];
  if (resolveSpawn(command, withSchema, ctx).ok) return { args: withSchema, jsonSchemaOmitted: false };
  return { args: [...base, ...tail], jsonSchemaOmitted: true };
}
