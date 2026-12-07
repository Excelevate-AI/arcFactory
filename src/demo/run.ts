import type { Io } from '../cli/io.ts';
import { runDemoScenario } from './scenario.ts';
import type { DemoOptions, DemoResult } from './types.ts';

/**
 * `arcfactory demo`: print the walkthrough as plain text (no colour) and exit 0 only if every assertion held.
 * `scenario` is injectable so the exit-code and printing rules can be tested without a second full run.
 */
export async function runDemo(io: Io, scenario: (opts: DemoOptions) => Promise<DemoResult> = runDemoScenario): Promise<number> {
  let result: DemoResult;
  try {
    result = await scenario({ clock: io.clock, onLine: (line) => { io.stdout.write(`${line}\n`); } });
  } catch (e) {
    io.stderr.write(`demo failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  const out = (text: string) => io.stdout.write(`${text}\n`);
  out('');
  out('== Result ==');
  out(`Demo directory (kept for inspection): ${result.dir}`);
  out('Artifacts:');
  for (const a of result.artifacts) out(`  ${a}`);
  const failed = result.assertions.filter((a) => !a.ok);
  for (const a of failed) out(`FAILED: ${a.id}: ${a.description} (${a.detail})`);
  if (failed.length === 0 && result.ok) {
    out(`RESULT: PASS: all ${result.assertions.length} assertions held. This is a demo, not evidence of a V1 release (Gate 0 has not been run).`);
    return 0;
  }
  out(`RESULT: FAIL: ${failed.length} of ${result.assertions.length} assertions did not hold.`);
  return 1;
}
