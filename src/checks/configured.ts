import { fail, ok, type Result } from '../domain/result.ts';
import type { CheckDefinition, ProjectPolicy } from '../domain/types.ts';
import { runCheck, type RunOptions } from './run.ts';
import type { CheckReceipt } from '../domain/types.ts';

/** AF-016: look up an owner-configured check by id. */
export function resolveCheck(policy: ProjectPolicy, id: string): Result<CheckDefinition> {
  const def = policy.checks.find((c) => c.id === id);
  return def ? ok(def) : fail(`check "${id}" is not configured in the project policy`);
}

function findConfigured(command: string, args: readonly string[], policy: ProjectPolicy): CheckDefinition | undefined {
  return policy.checks.find(
    (c) => c.command === command && c.args.length === args.length && c.args.every((a, i) => a === args[i]),
  );
}

/** True only when command and args exactly match a configured definition. */
export function isConfiguredCommand(command: string, args: readonly string[], policy: ProjectPolicy): boolean {
  return findConfigured(command, args, policy) !== undefined;
}

/**
 * Gate for model-suggested commands. A command that is not exactly a configured check is refused;
 * the message offers owner approval as the only way forward.
 */
export function refuseUnconfigured(command: string, args: readonly string[], policy: ProjectPolicy): Result<CheckDefinition> {
  const def = findConfigured(command, args, policy);
  if (def) return ok(def);
  const shown = [command, ...args].join(' ');
  return fail(`"${shown}" is not an owner-configured check and was not run. Add it to the project policy or request owner approval to run it once.`);
}

export interface PlannedReceipt { checkId: string; state: 'planned'; required: boolean }

/** Placeholders for status before anything has run. */
export function planReceipts(defs: readonly CheckDefinition[]): PlannedReceipt[] {
  return defs.map((d) => ({ checkId: d.id, state: 'planned', required: d.required }));
}

/** Run every required check sequentially, in order. A failure does not stop later checks. */
export async function runRequiredChecks(defs: readonly CheckDefinition[], opts: RunOptions): Promise<CheckReceipt[]> {
  const receipts: CheckReceipt[] = [];
  for (const def of defs) {
    if (def.required) receipts.push(await runCheck(def, opts));
  }
  return receipts;
}
