import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = 'usage: arcfactory demo\n\nRuns the synthetic demo on the real controller, with every simulated dependency labelled.';

const DEMO_MODULE = new URL('../../demo/index.ts', import.meta.url);

export async function run(_args: string[], io: Io): Promise<number> {
  if (!existsSync(fileURLToPath(DEMO_MODULE))) {
    io.stdout.write('demo is provided by `arcfactory demo` in wave 3\n');
    return 0;
  }
  try {
    const mod = (await import(DEMO_MODULE.href)) as { runDemo?: (io: Io) => number | void | Promise<number | void> };
    if (typeof mod.runDemo !== 'function') {
      return reportFailure(io, { error: 'src/demo/index.ts does not export runDemo(io)', stage: 'demo', workChanged: 'no', next: 'Reinstall arcFactory or report this build.' });
    }
    const code = await mod.runDemo(io);
    return typeof code === 'number' ? code : 0;
  } catch (e) {
    return reportFailure(io, { error: `demo failed: ${(e as Error).message}`, stage: 'demo', workChanged: 'unknown', next: 'Run "arcfactory doctor", then try "arcfactory demo" again; the demo works in its own temporary directory.' });
  }
}
