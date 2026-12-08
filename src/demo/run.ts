import { launchBrowser } from '../cli/browser.ts';
import type { Io } from '../cli/io.ts';
import { runDemoScenario } from './scenario.ts';
import type { DemoOptions, DemoResult } from './types.ts';

/**
 * `arcfactory demo`: print the walkthrough as plain text (no colour) and exit 0 only if every assertion held.
 * `scenario` is injectable so the exit-code and printing rules can be tested without a second full run.
 * `options.open` (the `--open` flag) opens the factory-floor snapshot the demo wrote in the default browser; without it nothing is ever opened.
 */
export async function runDemo(io: Io, scenario: (opts: DemoOptions) => Promise<DemoResult> = runDemoScenario, options: { open?: boolean } = {}): Promise<number> {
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
  if (options.open) {
    if (result.floor) await launchBrowser(io, result.floor.path);
    else out('--open: the demo wrote no factory-floor page, so there is nothing to open.');
  }
  for (const a of failed) out(`FAILED: ${a.id}: ${a.description} (${a.detail})`);
  // The factory-floor checks are listed apart from the walkthrough's own assertions, so that count stays what it always was.
  const floorChecks = result.floor?.assertions ?? [];
  const floorFailed = floorChecks.filter((a) => !a.ok);
  if (floorChecks.length > 0) {
    out(`Factory floor: ${floorChecks.length - floorFailed.length} of ${floorChecks.length} floor checks held (OBSERVED by the harness over the snapshot it wrote; the data it shows are SIMULATED).`);
    for (const a of floorFailed) out(`FAILED: ${a.id}: ${a.description} (${a.detail})`);
  }
  if (failed.length === 0 && floorFailed.length === 0 && result.ok) {
    out(`RESULT: PASS: all ${result.assertions.length} assertions held. This is a demo, not evidence of a V1 release (Gate 0 has not been run).`);
    return 0;
  }
  const walk = failed.length > 0 ? `${failed.length} of ${result.assertions.length} assertions did not hold` : `all ${result.assertions.length} assertions held`;
  out(`RESULT: FAIL: ${walk}${floorFailed.length > 0 ? `${failed.length > 0 ? ', and' : ', but'} ${floorFailed.length} of ${floorChecks.length} floor checks did not hold` : ''}.`);
  return 1;
}
