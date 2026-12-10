import { ATTACKS, attacksExitCode, attacksJson, renderAttacks, runAttacks, selectAttacks } from '../../attacks/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory attacks [--json] [--only <id>]',
  '',
  'Runs adversarial checks against the guards this repository ships. Each attack runs twice against the same real code: once with its guard turned off',
  '(a control: the attack must succeed, or the result is VACUOUS) and once as shipped (it must fail). Per attack the output says what it tries, what the',
  'control did, what the shipped code did, and what the result does NOT show.',
  '  --json         print the same results as JSON (schema arcfactory.attacks/1).',
  '  --only <id>    run only this attack (an id such as A03 or its name); repeat the flag or separate with commas for several.',
  'Outcomes: BLOCKED, BREACHED, VACUOUS, ERROR. VACUOUS and ERROR are never counted as a pass.',
  'Exit 0 only when every selected attack is BLOCKED. Otherwise the most serious outcome decides: 1 when any is BREACHED, 5 when any is ERROR (a run faulted),',
  '4 when any is VACUOUS (the control did not succeed). 3 is a usage error.',
  'Pure host-side library attacks: no Docker, no network, no model call, nothing written outside temporary directories. Gate 4 is not met (ADR-004).',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { json: { type: 'boolean' }, only: { type: 'string', multiple: true } }, io, usage);
  if (typeof p === 'number') return p;
  const all = io.attacks ?? ATTACKS;
  const picked = selectAttacks((p.values.only as string[] | undefined) ?? [], all);
  if (!picked.ok) return usageError(io, `unknown attack ${picked.unknown.map((u) => `"${u}"`).join(', ')} (known: ${all.map((a) => a.id).join(', ')})`, usage);
  const report = await runAttacks(picked.attacks);
  io.stdout.write(p.values.json === true ? `${JSON.stringify(attacksJson(report.results), null, 2)}\n` : renderAttacks(report.results));
  return attacksExitCode(report.results);
}
