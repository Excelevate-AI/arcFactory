import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmRetry } from './fs.ts';
import { scoreAttack } from './score.ts';
import type { Arm, Attack, AttackEnv, AttackResult, Guard } from './types.ts';

export interface AttackReport {
  results: AttackResult[];
  blocked: number;
  /** True only when at least one attack ran and every one of them is BLOCKED. VACUOUS and ERROR are never a pass. */
  allBlocked: boolean;
}

/**
 * Runs every attack twice against the same real code: first with its guard turned off (the control), then as shipped. The two runs are independent: a fault in one is
 * recorded as that arm's error, and the control always runs, so an unreliable harness is reported and never mistaken for a pass.
 */
export async function runAttacks(attacks: readonly Attack[], onResult?: (r: AttackResult) => void): Promise<AttackReport> {
  const made: string[] = [];
  const env: AttackEnv = {
    scratch(prefix) {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
      made.push(dir);
      return dir;
    },
  };
  const results: AttackResult[] = [];
  try {
    for (const a of attacks) {
      const arm = async (guard: Guard): Promise<Arm> => {
        try {
          return { ok: true, observation: await a.run(guard, env) };
        } catch (e) {
          return { ok: false, error: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 400) };
        }
      };
      const controlRun = await arm('off');
      const shippedRun = await arm('on');
      const result: AttackResult = { id: a.id, name: a.name, tries: a.tries, guard: a.guard, control: a.control, notShown: a.notShown, ...scoreAttack(controlRun, shippedRun), controlRun, shippedRun };
      results.push(result);
      onResult?.(result);
    }
  } finally {
    for (const dir of made.reverse()) rmRetry(dir);
  }
  const blocked = results.filter((r) => r.status === 'BLOCKED').length;
  return { results, blocked, allBlocked: results.length > 0 && blocked === results.length };
}
